---
name: image
description: 翻译、审校、分析或修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产的端到端处理方法，涵盖几何扫描、批量识字、消字封包、视觉 QA 与译图写回。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入；自定义覆盖本技能时须保留同包全部 `.mjs` 与 `.py` 文件。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

阶段例外（为集中核对整页原图与译图，调整公共流程如下）：

- **写回 QA 前不主动看图**：识字图集与整册 QA 初筛均经独立 `batch_llm_request` 消费，不将全册原图或对照图送入主控对话。写回 QA 前跳过 `glossary` 原稿图像核验，将 `translation` 的「可见文本补漏」统一移至整册 QA。
- **翻校阶段暂定策略**：翻译与纯文本审校期间不启用初始 `EXCLUDED` 的无框文字；依赖画面的称谓、指代、场景信息与特殊读音先暂定或记未决，留待整册 QA 核实（已有工程保留既定结果）。
- **QA 看图口径**：常规 QA 始终看整页对照图（左原图，右译图）以保持分镜与语境；仅遇极小注音、形近字或细微残笔疑点时，查阅对应识字图集或原图。
- **流程终点**：仅翻译或审校时按 `translation` 结束流程并说明待视觉核实项；需要生成或交付译图时按 `project-operation` 进入「写回与验证」。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序。

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批目标整体封装为一个 `.image` 资产（单图同样封包），不扫描游戏其余图片|
|当前格式的 `.image`|直接翻校或写回；需编辑且缺少准备目录时，按[维护与迁移指南](references/migration.md)展开|
|非空补丁缺 `patch.mask` 或含旧字段 `backgroundColor` 的旧包|按同一指南在工作区无损转换，核对后替换资产|

格式与透明通道：

- 支持静态 PNG、JPEG、WebP、BMP、AVIF 与单帧 GIF，不支持多帧动图。
- 默认保持原格式，未改页原字节直通；保留透明通道（GIF 量化为二值透明），QA 对照图与定位图以棋盘格显示透明底。

阅读方向与双页（仅按已有事实判断，不为确认方向提前看图）：

- 用户说明、作品资料或目录信息能确定分镜顺序时，从右向左传 `readingDirection: 'rtl'`，从左向右传 `'ltr'`；框内横竖排与阅读方向独立，不凭语言猜测。
- 仅传入 `readingDirection` 且用户指明或文件名明确标为合页（如 `012-013.jpg`）时纳入 `spreadPageIds`，宽图本身不足以证明跨页。
- 独立图片、CG、UI、方向未明或同批方向不统一时均省略两项；方向已知而跨页未明时只传 `readingDirection`。

# 导入准备

## 环境与设备

首次执行扫描、消字准备、成图或定位前，在独立 `workspace_run` 中检查共享环境缺口（仅成图或定位时省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';

console.log({
  missingPip: uv.missing(image.PIP_DEPENDENCIES),
  missingModels: image.missing_models(),
});
```

1. **无缺口**：直接进入后续步骤。
2. **有缺口**：先告知用户需下载或更新共享依赖与模型（全套模型约 108 MB，跨工程复用），再在独立调用中只补缺项：`missingPip` 非空执行 `await uv.run(['add', ...missingPip])`，模型缺失执行 `await image.prepare_models()`。
3. **跨调用生效**：安装或更新从**下一次** `workspace_run` 生效；失败时如实报告原始错误与受阻步骤。

设备与租约：

- 默认省略设备参数（优先独显或 macOS GPU，其余走 CPU）；脚本内部管理不可重入 `gpu` 租约，外层不得重复申请，排队期间勿重启。
- WebGPU 故障时脚本自动降级 CPU 完成当前步骤，直接沿用结果并按 `runtime.fallback` 说明原因。
- 仅用户指定或排障时强制 CPU：`scan(sources, scanDir, 'cpu')`；`prepareAndPack`、`repartitionAndPack`、`editRegions` 末尾 `options` 传 `{ device: 'cpu' }`。

## 扫描、识字与封包

按作品或独立交付范围分批，每批按页序构造 `sources`（`{ path, relativePath }`，POSIX 路径、保留原扩展名）并分配单段资产主名 `name`（不含 `/`）。多批同轮在一次 `workspace_run` 扫完全部批次并汇总为**唯一识字会话**，封包同样在一次 `workspace_run` 依次完成。

### 1. 几何扫描与识字清单

将扫描计划写入 `work/image/import-plan.json` 复用；**禁止重扫**（重扫会改变 `pageId`）。

```js
import { writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const batches = [{ name: 'book', sources, options: {} }]; // options 按需填 readingDirection / spreads
const scans = [];
for (const batch of batches) {
  const scan = await image.scan(batch.sources, `work/image/${batch.name}/scan`);
  scans.push({ name: batch.name, options: batch.options, scan });
}
const recognition = image.createRecognition(
  scans.map((item) => item.scan.directory),
  'work/image/recognize',
);
await writeFile('work/image/import-plan.json', JSON.stringify({ scans, recognition }, null, 2));
console.log({
  batches: scans.map(({ name, scan }) => ({ name, pages: scan.pages.length, sheets: scan.sheets, runtime: scan.runtime })),
  recognition,
});
```

`recognition.sheets === 0`（全部批次无检出文本）时跳过第 2 步，直接以空选区执行第 3 步封包。

### 2. 批量识字与核对

按文末「批量视觉请求」以 `thinking_downgrade: true` 提交识字清单，再调用 `image.readRecognition(recognition.directory, resultFiles)` 打印摘要（省略各批 `selected` 详情以控长）：

- **探针通过**：核验探针结果时 `issues` 为空即通过，立即提交 `recognition.restRequestFile`。
- **局部补跑**：出现局部失败、非 JSON 或缺键且 `retryRequestFile !== null` 时，沿用当前通道补跑一次并合并有效结果文件重读；探针补跑通过即提交 `restRequestFile`。补跑后仍留 `unresolved` 的区域记入待核清单交整册 QA 补录，**严禁写入占位符**。
- **空泡记录**：无框噪点已自动滤除；`droppedEmpty.bubble > 0` 时将 `droppedEmptyBubbles` 记入待核清单，供整册 QA 排查连体子格或异常空页。

### 3. 消字与封包

读取 `import-plan.json` 与对应 `recognized.batches[i].selected`（无图集时传 `[]`），依次调用 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`：

- 若传 `spreads`，按 `scan.pages` 将 `relativePath` 映射为 `spreadPageIds`（未命中直接报错）。
- 核对各批 `packed.pages` 与来源页数一致后，交回 `project-operation` 识别并提交新增（已有资产走「更新文件」）。
- 保留各批 `scan.directory`、`recognition.directory` 与最新 `packed.directory` 至交付完成。

# 原稿与条目

工程仅导入当前版式，备用整泡或子格留在包内，无需手动互斥。工程 `row_number` 为包内 `items.json` 从 `0` 开始的记录位置，可能不连续。保留的有字 `unframed` 区域维持初始 `EXCLUDED`。

|区域与初始状态|翻译与纯文本审校|整册 QA|
|---|---|---|
|`bubble`，`NONE`|按阅读顺序翻译；仅排除凭原文可确定的广告、页码和乱码，其余先译|结合分镜核对对白归属、连体气泡衔接与特殊读音|
|`unframed`，`EXCLUDED`|暂留原图，不凭文字单独启用|逐项对照画面确认；应译内容填译文并设 `PROCESSED`，其余保持排除|

## 内容取舍

以文字承担的作品信息为准，不以字数或句式完整度决定：

- **应译**：对白、独白、心声、框内或独立白底音效、分镜内旁白、时间地点、手写吐槽、搞笑警示、章节标题、人物简介与剧情梗概。
- **结合画面判断**：招牌、屏幕、纸条、海报对剧情、笑点或理解场景有用时翻译；封面、UI 贴图、透明底主体文字按用户指定范围处理。
- **排除出版杂项**：分镜外栏眉作品名、页边人物条、编者导语、周边或影视广告、社媒引导、下期预告、版权与虚构免责声明。
- **排除装饰与噪声**：无框手绘拟声拟态词、氛围艺术字、背景杂乱细字、页码、水印、扫描标记、孤立残片与无法还原的乱码。

## 文本与排版

- 默认自动折行；仅标题、宣传框等需固定分行时用 `\n`（竖排单 `\n` 紧邻换列并对齐上缘，`\n\n` 留空列并拆分文本组）。
- 保留有意义的空格，不用空格替代标点或换行；`PROCESSED` 且译文为空或纯空白时仅消字不写字。
- 句中按目标语言自然使用标点，原文句末无句号或逗号时不自行补上；竖排连续问叹号正常输入（排版时每组最多三个占一格）。

# 写回与验证

## 生成成图与报告

先提交工程变更，再在同一次 `workspace_run` 获取最新写回快照并成图（每次使用尚不存在的新输出目录），保存 `work/image/qa-targets.json` 供后续 QA 复用。

```js
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateFiles } from '@lg/project';
import * as image from '@lg-skill/image/scripts/image.mjs';

const { writeback } = await generateFiles();
const targets = [];
for (const asset of writeback?.files ?? []) {
  if (!/\.image$/iu.test(asset)) continue;
  const source = path.resolve('sources', asset);
  const input = path.resolve(writeback.input_path, asset, 'items.json');
  const result = await image.render({
    asset_path: asset,
    source,
    input,
    output: path.resolve('work/image/qa', asset),
    mode: 'qa',
  });
  targets.push({ asset_path: asset, source, input, ...result });
}
await writeFile('work/image/qa-targets.json', JSON.stringify(targets, null, 2));
console.log(targets.map(({ asset_path, report }) => ({ asset_path, ...report })));
```

|目的|`render` 选项|返回路径|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 与临时字号|`output_path`、`bilingual_output_path`|
|同时生成|`mode: 'all'` 或省略 `mode`|上述全部路径|

每次先读 `report.path` 指向的 `report.json` 做确定性体检：`files[]` 每页含 `pageId`、`path`、`qa` 与 `entries[]`（含 `regionId`、`row`、`kind`、`output`，绘字成功附 `fontSize`，失败附 `reason`）；`summary` 统计 `translated`（含仅消字）、`eraseOnly`、`originals`（主动保留加失败回退，不得全算漏译）、`failures`（带 `reason` 数）与 `smallFontCount`（`fontSize <= 12`）。

## 整册 QA

### 1. 按总页数分流

按全部目标资产总页数（`targets` 中 `report.pages` 之和）分流：

- **总页数 `<= 10`**：跳过批量巡检，全册直接进入第 2 步由主控精查。
- **总页数 `> 10`**：调用 `image.createQaInspection(targets, 'work/image/qa-inspect')` 保存计划至 `work/image/qa-inspect-plan.json`，再按文末「批量视觉请求」以 `thinking_downgrade: false` 提交巡检清单，并用 `image.readQaInspection(inspection.directory, resultFiles)` 汇总：
  - **探针通过**：未停止且未命中拒图、丢图或系统性通道故障即通过，立即提交 `inspection.restRequestFile` 并合并重读。
  - **零重试兜底**：局部失败、单请求超时或漏页**不额外重试**，对应页已自动标为 `fallback: true` 并与硬红黄框页、巡检命中页合并进入 `inspectPages` 交主控兜底。

### 2. 主控精查

将目标页（全册或 `inspectPages`）按 `asset_path` 分组，每组最多 `10` 页，在独立 `workspace_run` 中逐组精查：

1. 按 `row_number === entry.row` 在该资产最新快照定位 `item_id`、`src`、`dst` 与 `status`，不得用数组下标查找。
2. 并发查看整页对照图 `await Promise.all(paths.map((file) => ws.emitImage(file)))`（右图仅框出 `output === 'original'` 区域）；结合 `hardFailures`、`findings` 与 `fallback` 核对，并落实暂定项与导入待核清单。
3. 仅遇极小注音、形近字或细微残笔疑点时，查扫描目录 `recognize/index.json` 对应识字图集或 `originals/` 原图。
4. 每组将已查页、待修区域、原因与高风险页写入 `work/image/qa-progress.json`；中断后从未查页续查，全部查完再合批修复。

|画面与报告|核对与处理|
|---|---|
|青细框，无 `reason`|按「内容取舍」核实无框文字及排除或跳过气泡；应译内容填译文并设 `PROCESSED`，不借邻近误检框补字|
|黄粗框，`translation_incomplete`|补齐缺失译文；确属排除范围的设为 `EXCLUDED`|
|红粗框，`erase_failed`|补消字、更换消字模式或扩展消字掩码|
|红粗框，`layout_no_fit`|先精简译文或调整断行，再考虑分格或固定字号|
|无标记，`output === 'translated'`|误译杂项设 `EXCLUDED`；合并相邻无框文字时，已吸收邻区设 `PROCESSED` 且 `dst: ''`（仅消字，无需换包）；缺字、错行、跨框或多泡合排时核查译文、原文与格界|
|无译文、无标记且无条目|先查是否并入邻区；确认漏检应译正文或关键线索时，用 `inspectPage` 定位并通过 `editRegions` 的 `create` 补录|

风险分级与放行标准：

- **高风险页**：启用无框文字时，青框贴脸、跨分镜、覆盖复杂插图或网点、含密集多行文字的页面；对 `fontSize <= 12` 或明显偏小区域，结合画面区分正常小字与窄框挤压。
- **必须修复**：漏译正文或线索、误译杂项、黄红框、明显原文错漏或黏连、严重多泡合排、影响阅读的挤压/融色/遮挡、大面积残字、明显误擦、网点与透明边缘破损。
- **直接放行**：不影响语义与辨读的孤立单字气泡或拟声小泡漏检、轻微碰边、角度与深浅偏差、细小网点瑕疵及主观字号偏好，不为此定位、补录、试排或改包。

## 合批提交

按顺序执行（跳过无变更步骤），每次写入后重读最新快照：

1. **先提交条目**：合并提交 `items.updates`（启用、排除、修订译文与断行）；仅可在译文中纠正轻微识字误差或剥离黏连广告时无需换包。
2. **再替换资产**：仅需修改分格、几何、消字、版式属性或包内原文时，按下节完成同一资产的全部修复，再按 `project-operation` 的「更新文件」单独提交 `files.replaces`（`inheritance_mode: 'inherit'`，不与 `items.updates` 混批）。
3. **核对继承并补译**：核对回执的 `preserved`、`inherited` 与 `contested`，复核争议项与原文变化，补译切换、拆分或补录后的待译条目（新无框区同步确认是否启用），再合并提交 `items.updates`。

## 修复资产

同一资产依次处理分格、掩码与版式属性。每次编辑用新的输出目录、预览 PNG 与归档路径；成功后将 `preparedDir` 更新为新返回的 `directory`，失败时保留最后成功的目录。

### 切换或重划格界

1. 多泡挤在一侧先试 `image.splitBubble(preparedDir, { pageId, regionId })`，合回整泡用 `image.mergeBubble`（整泡或任一子格编号均可）；返回 `{ status: 'prepared' }` 表示已就地切换，无需重算消字。
2. 返回 `{ status: 'repartition_required' }` 或格界错误时，用同次 `scanDir` 与扫描记录 `group` 调用 `image.inspectGroup(scanDir, { pageId, group }, previewPath)` 查看整页编号图与 `lines`。
3. 按阅读顺序构造 `parts`（每项 `{ textBoxIds, translate?: true, message? }`）：每格至少一框、每 `textBoxId` 恰出现一次（注音随正文分配），**拆分或重组产生的新子格须对照原图填非空 `message`**。
4. 调用 `image.repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`。

缺少同次扫描目录时，禁止用新扫描编号修改旧包；按[维护与迁移指南](references/migration.md)展开维护或评估继承风险后重扫替换。

### 消字、掩码与补录

无需原扫描目录。画多边形前调用 `image.inspectPage(preparedDir, { pageId }, previewPath)`（可传 `regionIds` 限定范围），结合绿线（排版区）、洋红线（消字区）与 `regions[].boxNorm` 填写 `0~1000` 归一化多边形顶点（至少 3 顶点，如 `[[[4,710],[240,710],[220,965],[4,965]]]`）。汇总同一资产的全部编辑后一次调用 `image.editRegions(preparedDir, edits, outDir, archivePath)`：

|操作|`edits` 元素与取值|
|---|---|
|补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点涂抹失真试 `'contour'`（整泡自动展开至子格）|
|调整掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区域，`mode` 优先 `'add'`（也可用 `'remove'`/`'replace'`）；可附 `erase`，`target` 默认 `'both'`（仅补擦 `'erase'`，仅调排版 `'layout'` 且不传 `erase`）|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'`/`'unframed'`，`direction` 取 `'vertical-rl'`/`'horizontal-tb'`，`message` 填非空原文，按需附 `erase`、`textColor`、`angle`，新编号见 `created`|

### 版式属性与封包

传 `preparedDir` 与更新数组（每项含 `pageId`、`regionId` 与目标属性）：

- **字号**：先调断行或精简译文；定点 QA 可在 `render` 传 `fontSizes: [{ pageId, regionId, fontSize }]`（整数 `>= 4`，`null` 恢复自动）试排，确认后用 `image.setFontSizes` 固化。
- **倾角**：仅明显误倾时用 `image.setAngles` 修正，顺时针 `angle` 范围 `(-180, 180]`，传 `0` 或 `null` 归正。
- **字色**：仅误取描边、字底融色或双态按钮失真时用 `image.setTextColors` 修正 `textColor: [r, g, b]`。

最后一步为 `repartitionAndPack` 或 `editRegions` 时直接使用返回的 `package`；仅切换版式或改属性后调用 `image.pack(preparedDir, archivePath)`。只提交包含全部修复的最终归档，回到「合批提交」。

## 验收与看图上限

常规自动 QA 上限为 **1 轮整册核验 + 最多 1 次定点复核，严禁进入第 3 轮看图循环**。定点复核仅对目标资产以 `mode: 'qa'` 和非空不重复 `pageIds` 出图精查。

|首轮后改动|验收动作|
|---|---|
|无改动|直接整册出图并核对最终报告|
|仅改条目，未启用高风险无框区域|先整册出图；无失败项且无异常挤压小字时直接交付，否则仅复核异常页，修正后重出整册|
|改包或启用高风险无框区域|复核改包页与高风险页并集，修正后整册出图|

定点复核后仍难修复的个别区域设为 `EXCLUDED` 恢复原图并登记原因；凡有修正，先按「合批提交」写入，再重新生成写回快照与整册成图。用户明确指定精修时，仅对指定页修复并做选页 QA。

交付前逐项确认：

- 成果来自最新快照，采用 `mode: 'deliver'` 或 `'all'`，省略 `pageIds` 与临时字号；单双语目录文件与来源页一一对应，不以选页预览充当整册。
- 核对最终 `report.json` 的页数、`summary` 及每个 `reason`；失败回退、主动保留、仅消字与未完成项分开记录，不将回退原图报为翻译成功。
- 生成或写入中断时按 `project-operation` 核对已完成文件并补齐缺口；无法补齐时明确未交付范围，失败残留不作终稿。

# 交付说明

按 `project-operation` 汇总 `output_path` 单语译图与 `bilingual_output_path` 左右对照图，保留资产相对路径；报告、识字图集与 QA 产物留在工作区。汇报时说明：

- **交付概览**：交付的两个目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败数、低字号数）。
- **异常与放行**：按页列出未译、消字失败、排版失败与止损保留原图的 `regionId` 及原因，概述放行的轻微瑕疵。
- **处理覆盖**：阅读方向与双页采用情况、批量识字与批量 QA 是否回退主控或遗留未决区域、整册 QA 覆盖统计（巡检总页数、自动放行页数、主控精查与兜底页数、定点复核页数）、启用与排除条数及具体修复内容；未能看图时说明原因与影响。
- **精修提示**：提醒用户手调掩码、字色、角度、字号或补录小字耗时较长且收益不确定，如需精修请指定页面或具体问题。

# 批量视觉请求

导入识字与整册 QA 批量初筛均属低开销常规自动步骤，连续推进，**不向用户弹窗确认费用**，共用以下规则：

- **默认通道与会话复用**：默认调用 `batch_llm_request({ model_usage: 'batch_translation', thinking_downgrade, request_file })`。本会话一旦确认 `batch_translation` 支持图像或已因拒图回退 `agent`，后续批量视觉请求直接沿用已验证通道并全量提交 `requestFile`，不再重复探针。
- **探针提交流程**：
  - `probeRequestFile === null`（请求数 `<= 4`）或已验证通道：直接提交 `requestFile`，读取时传 `[all.result_file]`。
  - `probeRequestFile !== null`（请求数 `> 4`）且未验证通道：先提交 `probeRequestFile` 并用对应读取函数核验 `[probe.result_file]`（未提交请求计入 `pendingSheets`/`pendingRequests` 且 `complete === false` 属正常）；满足各阶段探针通过条件后立即提交 `restRequestFile`，最终合并本通道全部有效 `result_file` 重读。

结合 `batch_llm_request` 回执与读取结果统一分流异常：

|情形|判定依据|后续动作|
|---|---|---|
|用户停止批次|回执 `status === 'stopped'`|保留已有结果，本轮不再发起批量请求（QA 若已有结果文件则先读取已结算页）|
|系统性通道或认证故障|工具返回 `isError`，或整批因 `401`/`403`/`429`/`5xx`/网络不可达失败|**不回退主控**，如实报告原始故障（QA 仅批量工具异常而主控看图正常且剩余页数有限时，说明原因后可改由主控分组直查）|
|翻译模型拒图或丢图|本次为 `batch_translation`，且命中其一：① `noImage === true` 或非 JSON 正文表明未收到图；② 全员结算（`status === 'done'`、`unfinished === 0`）、零成功解析（`resolvedSheets === 0` 或 `resolvedRequests === 0`）且每项 `issues[].detail` 明确表明不支持或拒收图像（不单凭 HTTP 状态码）|不询问用户，改用 `model_usage: 'agent'`（保持各自 `thinking_downgrade`）以 `requestFile` 整批重跑一次；重读**仅传回退批次结果文件**并注明（只回退一次）|
|主控不支持图像|使用 `agent` 后仍命中上述拒图或丢图|识图时停止导入，QA 时停止看图 QA，明确告知当前通道不支持图像输入|
|局部失败、超时、非 JSON、缺键或漏页|不属上述情形|按各阶段处理（识图补跑 `retryRequestFile` 一次；QA 不重试，直接交主控兜底）|
