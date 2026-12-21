---
name: image
description: 翻译、审校、分析或修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产的端到端处理方法，覆盖几何扫描、跨页图集识字、消字封包、整册视觉 QA 与译图写回。脚本通过 `@lg-skill/image/scripts/image.mjs` 导入，自定义覆盖时须保留同包全部 `.mjs` 和 `.py` 文件。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

阶段例外（为集中对照整页原图与译图，调整公共流程如下）：

- **写回 QA 前不主动看图**：导入识字图集仅经独立的 `batch_llm_request` 消费，不经 `ws.emitImage` 进入主控对话。写回 QA 前不查看原图或中间图，跳过 `glossary` 原稿图像核验，将 `translation` 的「可见文本补漏」统一移至整册 QA。
- **翻校阶段暂定策略**：翻译与纯文本审校期间暂不启用初始为 `EXCLUDED` 的无框文字；依赖画面的称谓、指代、场景信息与特殊读音先暂定或记为未决，留待整册 QA 核实。已有工程保留此前已确认结果。
- **QA 看图口径**：常规 QA 始终以整页对照图保持分镜与语境；仅遇到极小注音、形近字或细微残笔疑点时，允许查看对应识字图集或原图核实。
- **流程终点**：仅翻译或审校时，按 `translation` 结束本次流程并说明尚待视觉核实的内容；需要生成或交付图片时，按 `project-operation` 进入「写回与验证」。

# 来源调查

按 `project-operation` 确认目标范围、封包批次与页序。

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批目标整体封装为一个 `.image` 资产（单图也封包），不扫描游戏其余图片|
|当前格式的 `.image`|直接翻校或写回；需编辑且缺少准备目录时，按[维护与迁移指南](references/migration.md)展开|
|非空补丁缺 `patch.mask` 或仍含 `backgroundColor` 的旧包|按同一指南在工作区无损转换，核对后替换资产|

格式与透明通道：

- 支持静态 PNG、JPEG、WebP、BMP、AVIF 与单帧 GIF，不支持多帧动图。
- 默认保持原格式，未改页直接复制原字节。
- 保留全透明底、半透明纯色底与透明边缘（GIF 量化为二值透明）；QA 对照图与 `inspectPage` 定位图以棋盘格显示透明背景。

漫画阅读方向与双页（仅按已有事实判断，不为确认方向提前看图）：

- 用户说明、作品资料或目录信息能确认分镜顺序时，从右向左传 `readingDirection: 'rtl'`，从左向右传 `'ltr'`；框内横竖排与阅读方向独立，不凭语言猜测。
- 仅用户指明或文件名明确标为合页（如 `012-013.jpg`）时才纳入 `spreadPageIds`，宽图本身不足以证明跨页。
- 独立图片、CG、UI、方向未明或同批方向不统一的漫画均省略两项参数，沿用扫描顺序；方向已知但跨页未明时只传 `readingDirection`。

# 导入准备

## 环境与设备

首次执行扫描、消字准备、成图或定位前，在独立的 `workspace_run` 中检查共享环境缺口（仅成图或定位时省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';

console.log({
  missingPip: uv.missing(image.PIP_DEPENDENCIES),
  missingModels: image.missing_models(),
});
```

按检查结果准备环境：

1. **无缺口**：直接进入后续步骤。
2. **有缺口**：先告知用户需下载或更新的共享依赖与模型（全套模型约 108 MB，跨工程复用），再在新的 `workspace_run` 中只补缺项：
   - Python 依赖：重新取得 `missingPip`，非空才执行 `await uv.run(['add', ...missingPip])`。
   - 推理模型：执行 `await image.prepare_models()`。
3. **跨调用生效**：安装或更新依赖后，从**下一次** `workspace_run` 开始使用；失败时如实报告原始错误与受阻步骤。

设备选择与降级：

- 默认省略设备参数，脚本优先使用独立显卡或 macOS 硬件 GPU，其余情况使用 CPU。
- 脚本内部按需申请不可重入的 `gpu` 租约，外层不得重复申请；多工程排队期间可能暂时无输出，不要重启。
- WebGPU 故障时脚本自动切至 CPU 完成当前步骤；直接沿用结果，按日志或 `runtime.fallback` 向用户说明原因。
- 仅用户指定或排障时强制 CPU：`scan(sources, scanDir, 'cpu')`；`prepareAndPack`、`repartitionAndPack`、`editRegions` 在末尾 `options` 中传 `{ device: 'cpu' }`。

## 扫描、识字与封包

按作品或独立交付范围划分封包批次，单批与多批走同一套 4 步流水线；批量识字属常规自动步骤且开销极低，直接连续推进，**不向用户弹窗询问确认费用**。

- 每批按页序构造 `sources`，每项提供 `{ path, relativePath }`（相对路径用 `/` 分隔，保留原文件名与扩展名），并使用独立的单段资产名 `name`（不含路径分隔符）。
- 同轮涉及多批作品时，须在同一次 `workspace_run` 扫完全部批次并汇总为**唯一识字会话**统一并发识字，最后在同一次 `workspace_run` 按批封包，不要拆成多轮独立识字。

### 1. 纯几何扫描与统一识字清单

在同一次 `workspace_run` 中循环调用 `image.scan`（自动复用常驻推理会话），紧接调用 `image.createRecognition` 汇总唯一识字会话，并将计划落盘到 `work/image/import-plan.json` 供后续复用（**不要重复扫描**，重扫会改变 `pageId`）：

```js
import { writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

// 单作品填 1 项，多作品依次列出；`name` 用不含 `/` 的单段资产主名，各批独立配置方向与合页。
const batches = [
  { name: 'book', sources, options: {} }, // 方向已知时填 { readingDirection: 'rtl' | 'ltr', spreads?: [...] }
];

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
  batches: scans.map(({ name, scan }) => ({
    name,
    directory: scan.directory,
    pages: scan.pages.length,
    sheets: scan.sheets,
    runtime: scan.runtime,
  })),
  recognition: {
    directory: recognition.directory,
    sheets: recognition.sheets,
    requestFile: recognition.requestFile,
    probeRequestFile: recognition.probeRequestFile,
    restRequestFile: recognition.restRequestFile,
  },
});
```

若 `recognition.sheets === 0`（全部批次均无检出文本），跳过第 2、3 步，直接以空选区执行第 4 步封包。

### 2. 提交批量识字

通过 `batch_llm_request({ model_usage: 'batch_translation', thinking_downgrade: true, request_file })` 并发消费识字图集（命中专用纯文本翻译模型时由后端自动回退主控）：

|情形|提交流程|
|---|---|
|`recognition.sheets <= 4`，或本会话已验证同一 `model_usage` 通道支持图像|直接提交 `request_file: recognition.requestFile`，完成后按第 3 步读取 `[all.result_file]`|
|`recognition.sheets > 4` 且本会话尚未验证该通道图像能力|先提交 `request_file: recognition.probeRequestFile`（全局仅首张探针）并按第 3 步核对 `[probe.result_file]`；探针通过后再提交 `request_file: recognition.restRequestFile`，最终合并读取本通道全部有效 `result_file`|

### 3. 读取结果与异常裁决

在 `workspace_run` 中调用 `image.readRecognition(recognition.directory, resultFiles)` 合并解析结果索引：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const { recognition } = JSON.parse(await readFile('work/image/import-plan.json', 'utf8'));
const recognized = image.readRecognition(recognition.directory, resultFiles); // 按执行顺序传入当前通道的全部有效 result_file
console.log({
  status: recognized.status,
  sheetsTotal: recognized.sheetsTotal,
  sheetsResolved: recognized.sheetsResolved,
  pendingSheets: recognized.pendingSheets,
  recognized: recognized.recognized,
  droppedEmpty: recognized.droppedEmpty,
  droppedEmptyBubbles: recognized.droppedEmptyBubbles,
  issues: recognized.issues,
  unresolved: recognized.unresolved,
  retryRequestFile: recognized.retryRequestFile,
  batches: recognized.batches.map(({ selected: _selected, ...summary }) => summary),
});
```

- **探针通过条件**（仅传入 `[probe.result_file]` 时）：此时 `pendingSheets > 0`、`status === 'partial'` 属正常；批次未停止且 `issues` 为空即探针通过，立即提交 `recognition.restRequestFile`。
- **异常裁决**：结合 `batch_llm_request` 回执与 `recognized.issues` 按下表分流：

|情形|判定依据|后续动作|
|---|---|---|
|用户停止批次|`batch_llm_request` 返回 `status === 'stopped'`|保留已有结果，本轮不再发起任何批量请求|
|通道或认证异常|工具返回 `isError`，或 `issues[].detail` 为 `401`/`403`/`429`/`5xx` 或网络超时|**不回退主控**；如实报告原始故障，待排除后处理|
|翻译模型不支持图像或丢图|本次使用 `batch_translation`，且命中其一：<br>① 任一项 `reason === 'no_image'`，或非 JSON 回复 `detail` 明确表明未收到图片；<br>② 本批已全员结算（`status === 'done'`、`unfinished === 0`、`sheetsResolved === 0`）且每项 `detail` 明确表明服务端拒收图像（仅凭 HTTP 状态码不判定）|不询问用户，改用 `batch_llm_request({ model_usage: 'agent', thinking_downgrade: true, request_file: recognition.requestFile })` 整批重跑一次，重新 `readRecognition` 时**仅传回退批次结果文件**，并在汇报中注明已回退主控（只回退一次）|
|主控也不支持图像|改用 `agent` 后仍命中上述拒图或丢图情形|停止导入，明确告知用户当前模型通道不支持图像输入|
|局部失败、非 JSON 或缺键|不属上述情形且 `retryRequestFile !== null`|沿用当前通道提交 `request_file: recognized.retryRequestFile` 统一补跑一次，合并本通道全部有效结果文件重新 `readRecognition`：<br>- 探针阶段补跑通过后，立即继续提交 `recognition.restRequestFile`；<br>- 全量/余量补跑后仍留在 `unresolved` 的个别区域记入待核清单交整册 QA 补录，**严禁写入占位符**|

- **判空核对**：无框背景噪点已自动滤除；若 `droppedEmpty.bubble > 0`，将 `droppedEmptyBubbles` 记入待核清单，供整册 QA 复核是否为连体子格或异常空页。

### 4. 一次全备消字与封包

识字收敛后，在同一次 `workspace_run` 中循环调用 `image.prepareAndPack` 完成全部批次的消字与封包（共享常驻推理会话，各批独立设置阅读方向与合页）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const { scans, recognition } = JSON.parse(await readFile('work/image/import-plan.json', 'utf8'));
const recognized =
  recognition.sheets > 0
    ? image.readRecognition(recognition.directory, resultFiles) // 按执行顺序传入最终收敛通道的全部有效 result_file
    : { batches: scans.map(({ scan }) => ({ directory: scan.directory, selected: [] })) };

for (let i = 0; i < scans.length; i++) {
  const { name, scan, options: raw = {} } = scans[i];
  const options = raw.readingDirection ? { readingDirection: raw.readingDirection } : {};
  if (raw.spreads?.length) {
    const byPath = new Map(scan.pages.map((p) => [p.relativePath, p.pageId]));
    options.spreadPageIds = raw.spreads.map((file) => {
      if (!byPath.has(file)) throw new Error('未找到双页文件 ' + file);
      return byPath.get(file);
    });
  }
  const packed = await image.prepareAndPack(
    scan.directory,
    recognized.batches[i].selected,
    `work/image/${name}/book`,
    `work/image/${name}/${name}.image`,
    options,
  );
  console.log({ name, ...packed });
}
```

排序与收尾约束：

- 只有已传 `readingDirection` 时才可传 `spreadPageIds`；按合页 `relativePath` 映射 `pageId`，不传文件名、页码或重复编号。
- 启用阅读方向时，双页先读完一侧再读另一侧，杂志页边出版长栏会自动后置以免打断分镜顺序；排序仅调整同页 `items.json`，同组子格保持连续，`regionId` 与 `image.json` 不变。
- 核对各批 `packed.pages` 与来源页数一致（无条目页仍保留原图），将各批 `packed.package` 交回 `project-operation` 识别并提交新增，已有资产走「更新文件」。
- 保留各批 `scan.directory`、识字会话 `recognition.directory` 及最新准备目录 `packed.directory` 至交付完成。

# 原稿与条目

工程仅导入当前版式，备用整泡或子格留在包内，无需手动互斥。工程 `row_number` 是包内 `items.json` 从 `0` 开始的记录位置，可能不连续。无框背景噪点已在识字阶段自动滤除，保留下来的有字 `unframed` 区域仍维持初始 `EXCLUDED`。

|区域与初始状态|翻译与纯文本审校|整册 QA|
|---|---|---|
|`bubble`，`NONE`|按阅读顺序翻译；仅排除凭原文即可确定的广告、页码和乱码，其余先译|结合分镜核对对白归属、连体气泡衔接与特殊读音|
|`unframed`，`EXCLUDED`|暂留原图，不凭文字单独启用|逐项对照画面确认；应译内容填入译文并设为 `PROCESSED`，其余保持排除|

## 内容取舍

以文字承担的作品信息为准，不以字数或句式完整度决定：

- **应译**：对白、独白、心声、明确框内或独立白底音效、分镜内旁白、时间地点、手写吐槽、搞笑警示、章节标题、整页或卷首人物简介与剧情梗概。
- **结合画面判断**：招牌、屏幕、纸条、海报对剧情、笑点或理解场景有用时翻译；封面、UI 贴图、透明底主体文字按用户指定范围处理。
- **排除出版杂项**：分镜外栏眉作品名、页边人物条、编者导语、周边或影视广告、社媒引导、下期预告、版权与虚构免责声明。
- **排除装饰与噪声**：无框手绘拟声词、拟态词、氛围艺术字、背景杂乱细字、页码、水印、扫描标记、孤立残片与无法还原的乱码。

## 文本与排版

- 默认自动折行。无框文字已备笔画级消字，在分组范围内避让邻区，仅在 QA 确认残字、误擦或范围不足时调整掩码。
- 标题、宣传框等需固定分行时用 `\n`；竖排中单个 `\n` 紧邻换列并对齐上缘，`\n\n` 留空列并拆分文本组。
- 保留有意义的空格，不用空格替代标点或换行；`PROCESSED` 的空译文或纯空白译文只消字不写字。
- 句中按目标语言自然使用标点，原文句末无句号或逗号时不自行补上；竖排连续问叹号正常输入，排版时每组最多三个占一格。

# 写回与验证

## 生成成图与报告

先提交工程变更，再在同一次 `workspace_run` 中取得最新写回快照并成图。对照交付范围核对 `writeback.files`，不遗漏目标资产；每次使用尚不存在的新输出目录。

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

`asset_path`、原稿展开目录 `source`、整册写回文件 `input` 与输出目录 `output` 均必填；定点复核只对目标资产调用，页编号不可跨资产混用：

|目的|`render` 选项|返回路径|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，传非空且不重复的 `pageIds`，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 和临时字号|`output_path`、`bilingual_output_path`|
|同时生成两类结果|`mode: 'all'` 或省略 `mode`|上述全部路径|

每次读取 `report.path` 指向的 `report.json` 做确定性体检（脚本按物理顺序合成，报告按阅读顺序列出当前版式区域）：

- `files[]` 每页含 `pageId`、`path`、`qa`（仅 `qa`/`all` 实际落盘）与 `entries[]`；每条 `entry` 含 `regionId`、`row`、`kind`、`output`，成功绘字附 `fontSize`，失败附 `reason`。
- `summary` 含 `translated`（含仅消字）、`eraseOnly`（`PROCESSED` 且纯空白译文仅消字）、`originals`（主动保留加失败回退）、`failures`（带 `reason` 的失败数）与 `smallFontCount`（`fontSize <= 12`）。不能把全部 `originals` 算作漏译。

## 整册 QA

按资产逐页核验，每组最多 10 页，每组使用独立的 `workspace_run`：

1. 按 `row_number === entry.row` 在当前资产最新快照中定位 `item_id`、`src`、`dst` 与 `status`，不用工程数组下标查找。
2. 将本组各页 `qa` 相对 `qa_path` 解析为 `paths`，执行 `await Promise.all(paths.map((file) => ws.emitImage(file)))` 查看整页对照图（左原图，右译图且仅框出 `output === 'original'` 区域）。
3. 对照画面、框上 `regionId` 与报告核查出图与漏检，并落实暂定称谓、指代、场景、特殊注音及导入待核清单。遇到极小注音、形近字或细微残笔看不清时，按**该批扫描目录的 `recognize/index.json`** 查看对应识字图集，或查看同目录 `originals/` 中的原图核实。
4. 每组按资产将已查页、待修区域、原因与高风险页写入 `work/image/qa-progress.json`；中断后从未查页接续，整册查完再合批修复。

|画面与报告|核对与处理|
|---|---|
|青细框，无 `reason`|逐项核实无框文字及排除或跳过的气泡；应译正文和线索填译文并设为 `PROCESSED`，不因无框一律跳过，不借邻近误检框补字|
|黄粗框，`translation_incomplete`|补齐缺失译文；确属排除范围的设为 `EXCLUDED`|
|红粗框，`erase_failed`|补消字、更换消字模式或扩展消字掩码|
|红粗框，`layout_no_fit`|先精简译文或调整断行，再考虑分格或固定字号|
|无标记，`output === 'translated'`|核对译文、仅消字与格界：<br>- 误译杂项设为 `EXCLUDED`；<br>- 合并翻译被拆分的相邻无框文字时，将已吸收的其余邻区设为 `PROCESSED` 且 `dst: ''`（仅消字，无需换包）；<br>- 缺字、错行、跨框或多泡合排时核查译文、原文与格界|
|无译文、无标记且无条目|先查是否并入邻区；确认漏掉应译正文或关键线索时，用 `inspectPage` 定位并通过 `editRegions` 的 `create` 补录|

风险分级与放行标准：

- **高风险页**：启用无框文字时，青框贴脸、跨分镜、覆盖复杂插图或网点、含密集多行文字的页面记为高风险页；对 `fontSize <= 12` 或明显低于同页常用字号的区域，结合画面区分正常小字与窄框挤压。
- **必须修复**：漏译正文或线索、误译杂项、黄红框、明显原文错漏或黏连、严重多泡合排、影响阅读的挤压/融色/遮挡，以及大面积残字、明显误擦、网点与透明边缘破损。
- **直接放行**：不影响语义与辨读的孤立单字语气泡或拟声小泡漏检、轻微碰边、角度与深浅偏差、细小网点瑕疵及主观字号偏好，不为此定位、补录、试排或改包。

## 合批提交

按顺序执行（跳过无变更步骤），每次写入后重读最新快照：

1. **先提交条目**：一次合并 `items.updates`（启用、排除、修订译文与断行）；能在译文中纠正轻微识字误差或剥离黏连广告时无需换包。
2. **再替换资产**：仅当分格、几何、消字、版式属性或包内原文本身需要修改时，按下节完成同一资产的全部修复，再按 `project-operation` 的「更新文件」单独提交 `files.replaces`（`inheritance_mode: 'inherit'`，不可与 `items.updates` 混批）。
3. **核对继承并补译**：页面相对路径、原图身份、区域编号与原文匹配的条目自动继承译文（行号变化不影响匹配）。核对回执的 `preserved`、`inherited` 与 `contested`，复核争议项与原文变化，补译切换、拆分或补录后的待译条目（新无框区同时确认是否启用），再合并提交 `items.updates`。

## 修复资产

同一资产依次处理分格、掩码与版式属性。输出目录、预览 PNG 与归档路径均使用新路径；生成新准备目录后将 `preparedDir` 更新为返回的 `directory`，后续编辑均基于它；失败时保留最后成功的目录，不提交半成品。

### 切换或重划格界

1. 多泡挤在一侧时先试 `image.splitBubble(preparedDir, { pageId, regionId })`，确需合回整泡时用 `image.mergeBubble`（传整泡或任一子格编号均可）。返回 `{ status: 'prepared' }` 表示已在原目录切换，无需重算消字。
2. 返回 `{ status: 'repartition_required' }` 或格界本身错误时，使用同一次扫描目录 `scanDir`：从扫描记录取 `group`，调用 `image.inspectGroup(scanDir, { pageId, group }, previewPath)` 查看整页编号图 `preview` 与 `lines`（每项含 `textBoxId`）。
3. 按阅读顺序构造 `parts`，每格提供 `{ textBoxIds, translate?: true, message? }`：
   - 每格至少一个框，每个 `textBoxId` 恰好出现一次（合回整泡时全部编入一格），注音框随正文分配。
   - 未变归属的旧子格可省略 `message` 自动沿用原有原文；**拆分或跨格重组产生的新子格必须对照原图显式填写非空 `message`**。
4. 调用 `image.repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`。纯拆分复用已有掩码与补丁，跨格重组或待拆区缺补丁时重算该组；无法安全拆开则保留原布局。

缺少同次扫描目录时，不用新扫描编号修改旧包：按[维护与迁移指南](references/migration.md)切换既有版式、调掩码或补录；确需重建格界时重新扫描准备整包，评估继承风险后再替换。

### 消字、掩码与补录

无需原扫描目录。纯换消字模式可直接操作；需要画多边形时先调用 `image.inspectPage(preparedDir, { pageId }, previewPath)`（可传 `regionIds` 限定范围），查看绿线（排版区）与洋红线（消字区），结合 `regions[].boxNorm` 的 `[x1, y1, x2, y2]` 填写 `0~1000` 归一化多边形顶点（每多边形至少 3 顶点，矩形 4 顶点，如 `polygons: [[[4,710],[240,710],[220,965],[4,965]]]`）。

收集同一资产的全部几何编辑，调用一次 `image.editRegions(preparedDir, edits, outDir, archivePath)`：

|操作|`edits` 元素与取值|
|---|---|
|补消字|`{ pageId, regionId, erase }`；通常传 `'auto'`，复杂网点涂抹失真时试 `'contour'` 环带填补（整泡编号会展开到全部子格）|
|调整掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区域，`mode` 优先 `'add'`，也可用 `'remove'`/`'replace'`；可附 `erase`，`target` 默认 `'both'`（仅补擦用 `'erase'`，仅调排版用 `'layout'` 且不传 `erase`）|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'`/`'unframed'`，`direction` 取 `'vertical-rl'`/`'horizontal-tb'`，`message` 填非空原文，可按需附 `erase`、`textColor` 或 `angle`，新编号见 `created`|

### 版式属性与封包

以下方法只改准备目录清单，传 `preparedDir` 和更新数组（每项含 `pageId`、`regionId` 与目标属性）：

- **字号**：先调断行或精简译文；试排时在定点 QA 的 `render` 传 `fontSizes: [{ pageId, regionId, fontSize }]`（像素整数 `>= 4`，`null` 恢复自动），确认后用 `image.setFontSizes` 固化。
- **倾角**：仅明显误倾时用 `image.setAngles` 修正，顺时针 `angle` 范围 `(-180, 180]`，传 `0` 或 `null` 归正。
- **字色**：仅误取描边、字底融色或双态按钮失真时用 `image.setTextColors` 修正 `textColor: [r, g, b]`。

最后一步为 `repartitionAndPack` 或 `editRegions` 时直接使用其返回的 `package`；仅切换版式、改清单或随后又改了属性时，调用 `image.pack(preparedDir, archivePath)`。只提交包含全部修复的最后一个归档，回到「合批提交」完成替换与补译。

## 验收与看图上限

常规自动 QA 上限为 **1 轮整册核验 + 最多 1 次定点复核，严禁进入第 3 轮看图循环**。定点复核合并目标页，用 `mode: 'qa'` 与 `pageIds` 出图并按整册 QA 核查。

|首轮后改动|验收动作|
|---|---|
|无改动|直接整册出图并核对最终报告|
|仅改条目，未启用高风险无框区域|先整册出图；报告无失败项且无异常挤压小字时直接交付，否则只复核异常页，修正后重出整册|
|改包或启用高风险无框区域|复核改包页与高风险页并集，修正后整册出图|

定点复核后仍难修复的个别区域设为 `EXCLUDED` 恢复原图并登记原因。凡有修正，先按「合批提交」写入，再重新生成写回快照与整册成图。用户明确指定精修时，仅对指定页修复并做选页 QA，无需重起整册核验。

交付前逐项确认：

- 成果来自最新快照，使用 `mode: 'deliver'` 或 `'all'`，省略 `pageIds` 与临时字号；单语与双语目录的文件与来源页一一对应，不以选页预览充当整册。
- 核对最终 `report.json` 的页数、`summary` 及每个 `reason`；失败回退、主动保留、仅消字与未完成项分开记录，绝不把回退原图报告为翻译成功。
- 生成或写入中断时按 `project-operation` 核对已完成文件并补齐缺口；无法补齐时明确未交付范围，失败残留不作终稿。

# 交付说明

按 `project-operation` 汇总 `output_path` 的单语译图与 `bilingual_output_path` 的左右对照图，分别保留资产相对路径；报告、识字图集与 QA 图留在工作区。汇报时说明：

- 实际交付的两个目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败数、低字号数）。
- 按页列出未译、消字失败、排版失败与止损保留原图的 `regionId` 及原因，概述放行的轻微瑕疵。
- 漫画阅读方向与双页排序采用情况、批量识字是否回退主控或存在遗留未决区域、整册与定点复核页数、启用与排除条数及具体修复内容；未能看图时明确说明原因与影响。
- 提醒用户：手调掩码、字色、角度、字号或补录小字耗时较长且收益不确定，如需进一步精修请指定页面或具体问题。
