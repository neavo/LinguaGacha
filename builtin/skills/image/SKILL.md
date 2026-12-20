---
name: image
description: 翻译、审校、分析或修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

用本技能把原图制成 `.image` 资产，并将工程译文绘回原图。脚本负责模型准备、本地推理、消字和成图。应用提供工程快照、共享模型目录与资源租约、`@lg/image` 包校验和 Chromium 绘字。通过 `@lg-skill/image/scripts/image.mjs` 调用脚本，自定义覆盖时保留同包全部 `.mjs` 和 `.py` 文件。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

**阶段例外**。为集中对照整页原图与译图，遵循以下规则。

- 写回 QA 前，不通过 `ws.emitImage` 或其他方式查看原图或中间图。跳过 `glossary` 的原稿图像核验，将 `translation` 的「可见文本补漏」移至整册 QA。
- 翻译与纯文本审校期间，暂不启用初始排除的无框文字。依赖画面的称谓、指代和场景信息先暂定或记为未决，留到 QA 核实。已有工程保留此前确认的处理结果。
- 看图始终保留整页分镜与语境，不切片、不局部放大。
- 仅翻译或审校时，按 `translation` 完成本次流程，说明尚待视觉核实的内容。需要生成或交付图片时，按 `project-operation` 进入「写回与验证」。

# 来源调查

按 `project-operation` 确认目标范围、批次和页序。

|来源|处理方式|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批目标整体封装为一个 `.image`，单图也封包。不扫描游戏中的其他图片|
|当前格式的 `.image`|已有工程资产直接翻校或写回。需要编辑且缺少准备目录时，按[维护与迁移指南](references/migration.md)展开|
|非空补丁缺少 `patch.mask` 或仍使用 `backgroundColor` 的旧包|按同一指南在工作区无损转换，核对后替换资产|

支持静态 PNG、JPEG、WebP、BMP、AVIF 和单帧 GIF，不支持多帧动图。默认保持原格式，未改页直接复制原字节。保留全透明底、半透明纯色底与透明边缘，GIF 使用二值透明。QA 对照图和 `inspectPage` 定位图以棋盘格显示透明背景。

**漫画阅读方向与双页**。按已有事实判断，不为确认方向提前看图。

- 用户说明、作品资料或目录信息能确认分镜从右向左时用 `rtl`，从左向右时用 `ltr`。框内横竖排与作品阅读方向相互独立，不凭语言或书写方向猜测。
- 仅用户指明或来源明确标为合页的文件按双页处理，例如页码明确的 `012-013.jpg`。宽图本身不足以证明跨页。
- 独立图片、CG、UI 和方向未明的漫画省略两项排序参数，沿用扫描顺序。方向已知但跨页未明时只传方向。
- 方向作用于整批。同批无法确认统一方向时保留扫描顺序，不把某一页的方向套到其他页。

# 导入准备

## 环境与设备

首次扫描、准备消字、成图或定位前，在独立的 `workspace_run` 中检查共享环境。仅成图或定位时省略 `missingModels` 一行。

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';

console.log({
  missingPip: uv.missing(image.PIP_DEPENDENCIES),
  missingModels: image.missing_models(),
});
```

无缺口时直接继续。有缺口时，先告知用户需下载或更新的共享依赖与模型。全套模型约 130 MB，跨工程复用。

1. 在新的 `workspace_run` 中重新导入上述模块，只补缺项。缺 Python 依赖时重新取得 `const missingPip = uv.missing(image.PIP_DEPENDENCIES)`，列表非空才执行 `await uv.run(['add', ...missingPip])`。缺模型时执行 `await image.prepare_models()`。
2. 安装后从下一次 `workspace_run` 开始使用。准备失败时报告原始错误，说明受阻步骤。

默认省略设备参数，脚本优先使用独立显卡或 macOS 硬件 GPU，其余情况使用 CPU。

- 脚本按需申请不可重入的 `gpu` 租约，外层不要重复申请。多工程排队期间可能暂时无输出，不要重启。
- WebGPU 失败后脚本自动切换至 CPU。沿用结果，按日志或 `runtime.fallback` 向用户说明原因。
- 仅用户指定或排障时强制 CPU。扫描用 `image.scan(sources, scanDir, 'cpu')`，`prepareAndPack`、`repartitionAndPack` 与 `editRegions` 在末尾的 `options` 中传 `{ device: 'cpu' }`。

## 扫描、注音与全选封包

按页序构造 `sources`，每项提供 `{ path, relativePath }`。相对路径用 `/` 分隔，保留原文件名和扩展名。多批按顺序处理，每批使用独立的新目录。以下为单批示例，先把 `sources` 换成目标清单。没有注音候选时在同一次 `workspace_run` 中顺序完成扫描与封包。

**注音裁决**

`message` 保留全部识别文字。竖排气泡命中疑似注音时，`ruby` 列出假名 `text`、对应正文列 `base` 及各自的 `textBoxId`、`baseTextBoxId`。`body` 会去掉该条的**所有**候选注音。

|同一条中的候选|处理方式|
|---|---|
|全部是对应汉字的常规读音，如 `正直` 的 `しょうじき`|把该条的 `pageId/regionId` 加入 `useBody`，用 `body` 覆盖送翻原文|
|任一候选含双关、指代、可能是正文或尚不确定|保留 `message`，登记待核项。翻译时兼顾字面与读音，如 `自衛隊` 旁的 `われわれ` 含「我们」之意，QA 时结合画面确认|

全选 `bubble` 和 `unframed`，为后续 QA 准备排版掩码与消字补丁。覆盖原文不删除 OCR 行框，所有行仍参与消字和取色。

**执行与续跑**

- 首次执行保持 `resume = false`。有候选时先输出 `pending`，本次不封包。输出截断时按页读取保存在工作区的完整结果。
- 审阅后改为 `resume = true`，填入已确认的 `useBody`，用同一批次的结果继续。即使决定全部保留读音，也要续跑完成封包。不要重新扫描，重新扫描会生成新的 `pageId`。

```js
import { readFile, writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const resume = false;
const useBody = new Set([]); // 续跑时填入已确认的 'pageId/regionId'
const options = {}; // 已确认方向时填入 { readingDirection: 'rtl' } 或 { readingDirection: 'ltr' }
const spreads = []; // 仅在方向已知时填入已确认双页的 relativePath
const resultPath = 'work/image/scan-result.json';
const scan = resume
  ? JSON.parse(await readFile(resultPath, 'utf8'))
  : await image.scan(sources, 'work/image/scan');
if (!resume) await writeFile(resultPath, JSON.stringify(scan));

const pending = scan.pages.flatMap(({ relativePath, pageId, records }) =>
  records.filter(r => r.ruby).map(r => ({ relativePath, pageId, ...r })),
);
if (!resume && pending.length) {
  console.log(JSON.stringify(pending, null, 2));
} else {
  if (spreads.length) {
    const ids = new Map(scan.pages.map(p => [p.relativePath, p.pageId]));
    options.spreadPageIds = spreads.map(file => {
      if (!ids.has(file)) throw new Error('未找到双页文件 ' + file);
      return ids.get(file);
    });
  }
  const selected = scan.pages.flatMap(({ pageId, records }) =>
    records.map(({ regionId, body }) => {
      const pick = { pageId, regionId };
      if (body && useBody.has(pageId + '/' + regionId)) pick.message = body;
      return pick;
    }),
  );
  const packed = await image.prepareAndPack(
    scan.directory, selected, 'work/image/book', 'work/image/book.image', options,
  );
  console.log(packed);
}
```

只有已传 `readingDirection` 时才可传 `spreadPageIds`。用已确认的合页相对路径逐一匹配 `scan.pages[].relativePath`，填入对应的 `pageId` 数组，不传文件名、页码或重复编号。双页先读完一侧再读另一侧。排序只调整同页 `items.json`，同组子格保持连续，`regionId` 和 `image.json` 不变。

**封包完成后**，核对 `packed.pages` 与来源页数。无条目页仍保留原图。将 `packed.package` 交回 `project-operation` 识别并提交新增，已有资产走「更新文件」。保留 `scan.directory`、扫描结果与最新准备目录 `packed.directory` 至交付完成。

# 原稿与条目

工程只导入当前版式，备用整泡或子格留在包内，无需手动互斥。工程 `row_number` 是包内 `items.json` 从零开始的记录位置，可能不连续。

|区域与初始状态|翻译与纯文本审校|整册 QA|
|---|---|---|
|`bubble`，`NONE`|按阅读顺序翻译。只排除凭原文即可确定的广告、页码和乱码，其余先译|结合分镜检查对白归属、连体气泡衔接和特殊读音|
|`unframed`，`EXCLUDED`|暂留原图，不凭文字单独启用|逐项对照画面确认。应译内容填入译文并设为 `PROCESSED`，其他保持排除|

## 内容取舍

以文字承担的作品信息为准，不以字数或句式完整度决定。

- **应译**。对白、独白、心声、明确框内或独立白底的音效、分镜内旁白、时间地点、手写吐槽、搞笑警示、章节标题、整页或卷首专用人物简介与剧情梗概。
- **结合画面判断**。招牌、屏幕、纸条、海报对剧情、笑点或理解场景有用时翻译。封面、UI 贴图、透明底主体文字按用户指定范围处理。
- **排除出版杂项**。分镜外的栏眉作品名、页边人物条、编者导语、周边或影视广告、社媒引导、下期预告、版权和虚构免责声明。
- **排除装饰与噪声**。无框手绘拟声词、拟态词、氛围艺术字、背景杂乱细字、页码、水印、扫描标记、孤立注音残片、无法还原的 OCR 乱码。

## 文本与排版

- 默认自动折行。无框文字在 OCR 分组范围内避让邻区，已有笔画级消字准备，仅在 QA 确认残字、误擦或范围不足时调掩码。
- 标题、宣传框等需要固定分行时使用 `\n`。竖排时单个 `\n` 紧邻换列并对齐上缘，`\n\n` 留空列并拆分文本组。
- 保留有意义的空格，不用空格替代标点或换行。`PROCESSED` 的空译文和纯空白译文会只消字不写字。
- 句中按目标语言自然使用标点。原文句末没有句号或逗号时不自行补上。竖排连续问叹号正常输入，排版时每组最多三个占一格。

# 写回与验证

## 生成成图与报告

先提交变更，再在同一次 `workspace_run` 中取得最新写回快照并成图。对照交付范围核对 `writeback.files`，不要漏掉目标资产。每次使用尚不存在的输出目录。

```js
import path from 'node:path';
import { generateFiles } from '@lg/project';
import * as image from '@lg-skill/image/scripts/image.mjs';

const { writeback } = await generateFiles();
for (const asset of writeback?.files ?? []) {
  if (!/\.image$/iu.test(asset)) continue;
  const result = await image.render({
    asset_path: asset,
    source: path.resolve('sources', asset),
    input: path.resolve(writeback.input_path, asset, 'items.json'),
    output: path.resolve('work/image/qa', asset),
    mode: 'qa',
  });
  console.log(result);
}
```

`asset_path`、原稿展开目录 `source`、整册写回文件 `input` 与 `output` 均必填。按下表切换模式，同时换用新目录。定点复核只对目标资产调用，页面编号不能跨资产混用。

|目的|`render` 选项|返回路径|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，传非空且不重复的 `pageIds` 数组，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 和临时字号|`output_path`、`bilingual_output_path`|
|同时生成两类结果|`mode: 'all'` 或省略 `mode`|上述全部路径|

每次读取 `report.path` 指向的 `report.json`。脚本按 `image.json` 的物理顺序合成补丁与字层，报告按阅读顺序列出当前版式的区域。

- `files[]` 每页含 `pageId`、相对路径 `path`、QA 相对路径 `qa` 和 `entries[]`。只有 `qa` 和 `all` 模式实际生成 QA 图。
- 每个区域含 `regionId`、`row`、`kind` 和 `output`。成功绘字附原图像素字号 `fontSize`，失败附 `reason`。
- `summary.translated` 包含只消字的区域。`summary.originals` 包含主动保留和失败回退，`summary.failures` 是其中有失败原因的数量。不能将所有原图区域都算作漏译。

## 整册 QA

按资产逐页核验，每组最多 10 页，每组使用独立的 `workspace_run`。

1. 在当前资产最新快照中按 `row_number === entry.row` 找到 `item_id`、`src`、`dst` 与 `status`。不要按工程数组下标查找。
2. 将本组各页 `qa` 相对 `qa_path` 解析为 `paths`，执行 `await Promise.all(paths.map(file => ws.emitImage(file)))` 查看整页。左侧为原图，右侧仅框出 `output === 'original'` 的区域。
3. 对照画面、框上 `regionId` 和报告，既查条目是否正确出图，也从原图反查有无漏检。核实暂定称谓、场景、指代和特殊注音。
4. 每组按资产把已查页、待修区域、原因与高风险页记入 `work/image/qa-progress.json`。中断后从未查页接续，整册核验后合批处理。

|画面与报告|核对与处理|
|---|---|
|青细框，无 `reason`|逐项核实无框文字及排除或跳过的气泡。应译正文和关键线索填译文并设为 `PROCESSED`。不因无框一律跳过，不借用邻近误检框补字|
|黄粗框，`translation_incomplete`|补齐缺失译文，确属排除范围的设为 `EXCLUDED`|
|红粗框，`erase_failed`|补消字、更换消字模式或扩展消字掩码|
|红粗框，`layout_no_fit`|先精简译文或调整断行，再考虑分格或固定字号|
|无标记，`output === 'translated'`|核对译文和仅消字的空白译文。误译杂项设为 `EXCLUDED`。缺字、错行、跨框或多泡合排时核查译文、OCR 与格界|
|无译文、无标记且无对应条目|先查是否并入邻区。确实漏掉应译正文或关键线索时，用 `inspectPage` 定位并通过 `editRegions` 的 `create` 补录|

**风险与修复标准**

- 启用无框文字时，青框贴脸、跨分镜、覆盖复杂插图或网点、含密集多行文字的页面记为高风险页。对 `fontSize <= 12` 或明显低于同页常用字号的区域，结合画面区分正常小字与窄框挤压。
- 必须处理漏译正文或线索、误译杂项、黄红框、明显 OCR 错漏或黏连、严重多泡合排，以及影响阅读的挤压、融色和遮挡。发现大面积残字、明显误擦、网点与透明边缘破损时也要修复。
- 不影响语义和辨读时，孤立单字语气泡或拟声小泡漏检、轻微碰边、角度与深浅偏差、细小网点瑕疵和主观字号偏好直接放行。不为此定位、补录、试排或改包。

## 合批提交

按下列顺序处理，跳过没有变更的步骤。每次写入后重新读取最新快照。

1. **先提交条目**。一次合并 `items.updates`，包括启用、排除、修订译文与断行。能在译文中纠正 OCR 误读或剥离黏连广告时无需换包。
2. **再替换资产**。只有分格、几何、消字、版式属性或包内原文本身需要修改时，按下节完成同一资产的全部修复。按 `project-operation` 的「更新文件」单独提交 `files.replaces`，使用 `inheritance_mode: 'inherit'`，不可与 `items.updates` 混批。
3. **核对继承并补译**。页面相对路径、原图身份、区域编号和原文匹配的条目可继承译文，行号变化不影响匹配。核对回执的 `preserved`、`inherited` 与 `contested`，异常丢失按「更新文件」处理。重新定位当前版式，复核争议项和原文变化，补译切换、拆分或补录后仍待译的条目。新无框区域也要核对是否需启用，再合并提交 `items.updates`。

## 修复资产

同一资产依次处理分格、掩码与版式属性。输出目录、预览 PNG 和归档路径均使用新路径。生成新准备目录后，将 `preparedDir` 更新为返回的 `directory`，后续修改都基于它。失败时保留最后成功的目录，不提交半成品。

### 切换或重划格界

1. 多个气泡的文字挤在一侧时优先尝试 `image.splitBubble(preparedDir, { pageId, regionId })`。确需合回整泡时用 `image.mergeBubble`。传整泡或任一子格编号均可。返回 `{ status: 'prepared' }` 表示已在原目录切换，无需重算消字，转到后续编辑或封包。
2. 返回 `{ status: 'repartition_required' }` 或格界本身错误时，需要同一次扫描目录 `scanDir`。从扫描记录取 `group`，调用 `image.inspectGroup(scanDir, { pageId, group }, previewPath)`，查看返回的整页编号图 `preview` 与 `lines`。
3. 按阅读顺序构造 `parts`，每格形如 `{ textBoxIds, translate: true }`。每格至少一个框，每个 `textBoxId` 恰好出现一次。合回整泡时全部编入一格。注音框跟随正文，即使不送翻读音也要分配。新格需保留人工整理的原文时显式传该格的 `message`。
4. 调用 `image.repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`。纯拆分复用已有掩码与补丁，未拆子格保留原材料。跨格重组或待拆区缺补丁时重新准备该组。文字核重叠或落在可用区域外时核对分组，无法安全拆开则保留原布局。

没有同次扫描目录时，不用新扫描编号修改旧包。可按[维护与迁移指南](references/migration.md)切换已有版式、调整掩码或补录。仍需重建格界时，单独重新扫描并准备整包，核对旧包的人工调整和译文继承风险后再替换。

### 消字、掩码与补录

无需原扫描目录。纯换消字模式可直接操作。需要画多边形时先调用 `image.inspectPage(preparedDir, { pageId }, previewPath)`。默认标出全部物理区域，也可在第二个参数中传 `regionIds` 限定范围。

查看整页刻度图，绿线为排版区，洋红线为消字区。结合 `regions[].boxNorm` 的 `[x1, y1, x2, y2]` 填写归一化顶点，横纵坐标均为 `0~1000`。每个多边形至少三个顶点，矩形写四个顶点，例如 `polygons: [[[4,710],[240,710],[220,965],[4,965]]]`。

收集同一资产的全部几何编辑，调用一次 `image.editRegions(preparedDir, edits, outDir, archivePath)`。

|操作|`edits` 元素与取值|
|---|---|
|补消字|`{ pageId, regionId, erase }`。通常传 `'auto'`，复杂网点涂抹失真时试 `'contour'` 环带填补。整泡编号会展开到全部子格|
|调整掩码|`{ pageId, regionId, mode, polygons }`。指定物理子格或独立区域。优先用 `'add'` 扩展，也可用 `'remove'` 或 `'replace'`。可附 `erase` 指定消字模式。`target` 默认 `'both'`，仅补擦用 `'erase'`，仅调整排版用 `'layout'` 且不传 `erase`|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`。`kind` 取 `'bubble'` 或 `'unframed'`，`direction` 取 `'vertical-rl'` 或 `'horizontal-tb'`。`message` 填非空原文，可按需附 `erase`、`textColor` 或 `angle`。新编号见 `created`|

### 版式属性与封包

以下方法只改准备目录内的清单。传 `preparedDir` 和更新数组，每项含 `pageId`、`regionId` 与对应属性。

- **字号**。先调整断行或精简译文。需要试排时参考报告字号，在定点 QA 的 `render` 中传 `fontSizes: [{ pageId, regionId, fontSize }]`。原图像素整数至少为 4，`null` 恢复自动。确认后用 `image.setFontSizes` 固化同一数组。
- **倾角**。扫描已自动估角，仅明显误倾时用 `image.setAngles` 修正。顺时针 `angle` 范围为 `(-180, 180]`，传 `0` 或 `null` 归正。
- **字色**。仅误取描边、字底融色或双态按钮失真时用 `image.setTextColors` 修正 `textColor: [r, g, b]`。

最后一步为 `repartitionAndPack` 或 `editRegions` 时直接使用其返回的 `package`。仅切换版式、改清单或在生成归档后又做了这些修改时，调用 `image.pack(preparedDir, archivePath)`。只提交包含全部修复的最后一个归档，返回「合批提交」完成替换与补译。

## 验收与看图上限

常规自动 QA 最多一轮整册核验和一次定点复核。定点复核合并目标页，用 `mode: 'qa'` 和 `pageIds` 出图，按整册 QA 的方法查看。不要逐项反复试排或进入第三轮看图。

|首轮后改动|验收动作|
|---|---|
|无改动|直接整册出图并核对最终报告|
|仅改条目，未启用高风险无框区域|先整册出图。报告无失败项和异常挤压小字时直接交付。否则只复核异常页，修正后重出整册|
|改包或启用高风险无框区域|复核改包页与高风险页的并集，修正后整册出图|

定点复核后仍难修复的个别区域可设为 `EXCLUDED` 恢复原图并登记原因。凡有修正，先按「合批提交」提交，再重新生成写回快照和整册成图。用户明确指定精修时，仅对指定页修复并做选页 QA，无需重新发起整册核验。

**交付前逐项确认**

- 成果来自最新快照，使用 `mode: 'deliver'` 或 `'all'`，省略 `pageIds` 与临时字号。两个目录中的文件与来源页逐一对应，不能用选页预览代替整册。
- 核对最终 `report.json` 的页数、区域统计及每个 `reason`。失败回退、主动保留和未完成项分开记录。仍有失败时明确说明影响，不将回退原图报告为翻译成功。
- 生成或写入中断时按 `project-operation` 核对已完成文件并补齐缺口。不能补齐时说明未交付范围，失败残留不作为终稿。

# 交付说明

按 `project-operation` 汇总 `output_path` 的单语译图和 `bilingual_output_path` 的左右对照图，分别保留资产相对路径。报告和 QA 图留在工作区。

- 提供实际交付的两个目录、总页数及最终报告中的区域统计。
- 按页列出未译、消字失败、排版失败和止损保留原图的区域编号与原因，概述放行的轻微瑕疵。
- 说明漫画阅读方向与双页排序采用情况、整册和定点复核页数、启用与排除条数及修复内容。未能看图时明确说明原因与影响。
- 提醒用户手调掩码、字色、角度、字号或补录小字耗时较长且收益不确定，可指定页面或问题继续精修。
