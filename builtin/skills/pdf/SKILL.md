---
name: pdf
description: 翻译、审校、分析、修改 PDF 文件前必须加载
---

内置解析器不识别 PDF，原稿经 `generic-package` 封装为 `.generic` 资产进入工程。处理 PDF 通用包时同时加载 `generic-package`；脚本统一从 `@lg-skill/pdf/scripts/pdf.mjs` 导入（自定义覆盖须保留同包全部 `.mjs` 与 `print.css`）。

技能加载后提醒用户使用「GPT/Gemini」等视觉能力较强的模型以获得更佳效果。

阶段例外：

- **导入准备**：新 PDF 封包入库后，经 `batch_llm_request` 对全部页面一步完成识图与预译，收拢断句与跨页译名并回填 `items.updates`（译稿置 `PROCESSED`、封面/空白/纯地图置 `EXCLUDED`），跳过 `batch_item_translation`；用户明确要求仅导入不翻译时除外。
- **术语与审校**：新 PDF 已在导入准备完成跨页译名统一时，`glossary` 直接沉淀该结果，`translation` 审校仅处理客观 `warnings`，跳过纯文本分散采样循环；已有 PDF 资产按「原稿与条目」局部重译或 `translation` 常规翻校。
- **写回与视觉复核**：仅纯文本翻校时不自动写回；要求写回验错、视觉审校或交付时执行「写回与验证 → 并行视觉复核」（默认仅核特殊版面元素与异常告警页，上限 1 轮首轮 + 最多 1 次定点复核）。

# 来源调查

按材料形态确定处理入口：

|材料形态|识别特征|处理入口|
|---|---|---|
|原始 `.pdf` 文件|上传目录或本机 `.pdf` 文件，不属于内置解析器范围|按「导入准备」封包入库并完成识图预译|
|正式 PDF 通用包|`.generic` 资产，展开目录含 `source.pdf`、`pdf.json`、`writeback.mjs` 与非空 `items.json`|直接翻校、局部重译、修改或写回|
|旧版静态迁移包|`.generic` 资产，展开目录含 `legacy-pdf.json` 且 `items.json` 为空数组 `[]`|先读取 [旧版 PDF 迁移指南](references/migration.md) 完成转换与旧译稿回填|

依赖就绪后，调 `pdf.inspect(source)` 读取原稿摘要（`digest`）、页数、尺寸、旋转、页码标签和内嵌文字；仅只读调查且原稿无内嵌文字时，可按需用 `pdf.renderPage(source, { page })` 抽看 1–2 页（进入批量识译流程时不提前看图）。

# 导入准备

## 环境与依赖

任何阶段首次调用 PDF 脚本前，先核对共享 npm 环境缺口：

```js
import { npm } from '@lg/npm';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';
console.log({ missing: npm.missing(pdf.NPM_DEPENDENCIES) });
```

- `missing` 非空时先告知用户「首次处理 PDF 需要下载约 15–20 MB 的 npm 依赖，后续跨工程复用」，再在独立调用中执行 `await npm.run(['install', '--save-exact', ...missing])`，从**下一次** `workspace_run` 生效。
- `@lg/pdf` 只导出 `printPdf(html)`（静态 HTML 打印，禁用脚本与外部资源）；需要底层结构读取时直接 `import * as mupdf from 'mupdf'` 并及时释放对象。

## 1. 封包入库与请求打包

1. **封包并提交资产**：调 `pdf.prepareAndPack(source, output)` 读取一次原稿并封装 `.generic` 包，将返回的 `output_path` 交回 `project-operation` 识别并提交 `files.creates`（更换底稿 PDF 须重新封包并按「更新文件」提交，摘要变化会使旧 `pdf-image:DIGEST/...` 失效）：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';
console.log(await pdf.prepareAndPack('uploads/book.pdf', 'work/book.pdf.generic'));
```

- 无内嵌文字页与同文档重复页会自动附加 `[PAGE N - NO TEXT]` 或 `[PAGE N - DUPLICATED PAGE]` 防冲突占位标识；**译稿 `dst` 严禁翻译或复制这类标识**。
- 用户明确要求仅导入不翻译时，导入收尾即结束，跳过下方识图与预译。

2. **种子术语与请求打包**：资产入库后加载 `writing-guide` 与 `writing-guide/references/translation.md`。多页文档快速浏览目录、前几页原文与既有术语表，将体裁要点与核心专名（3–8 行）填入 `context`，再调 `pdf.prepareTranslate` 打包单页请求（每次新会话使用新目录）：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

const meta = await ws.readDataset('project_meta');
// 局部翻译或重译在目标对象内传 `pages: [1, 2, ...]`；全量待译省略 `pages` 默认取 `NONE`
const session = await pdf.prepareTranslate(
  [{ asset_path: 'book.pdf.generic' /*, pages: [1, 2] */ }],
  await ws.readDataset('items'),
  'work/pdf/translate',
  { targetLanguage: meta.target_language, context: '体裁与核心专名约定...' },
);
console.log({ totalPages: session.totalPages, probeFile: session.probeFile, requestFile: session.requestFile });
```

- `session.totalPages === 0` 时无需调用模型，直接结束本步。

## 2. 探针预检与批量执行

调用 `batch_llm_request({ model_usage: 'batch_translation', thinking_downgrade: true, request_file })`：

1. `session.probeFile !== null` 时先跑探针，再调 `pdf.collectTranslate('work/pdf/translate', probeResultFile, items)` 预检（`!noImage && retryFile === null` 即通过）；通过后再跑 `session.requestFile`，汇总全部 `result_file` 调 `collectTranslate`。
2. 按 `collectTranslate` 结果处置：

|结果情形|后续动作|
|---|---|
|`noImage === true` 或用户停止|立即中止并如实报告（纯文本模型或通道拒图）|
|`retryFile !== null`|用 `retryFile` 仅重跑失败页并追加重收（最多续跑 2 次）；仍失败的个别页按 `failedPages[].source_pdf` 看原页补齐（保留原页置 `EXCLUDED` 避免残留 `NONE`）或记为未决，不重跑成功页|
|`complete === true`|进入「收拢、回填与术语沉淀」|

## 3. 收拢、回填与术语沉淀

用 **1–2 次合并脚本**对 `collected.itemUpdates` 做定向纯文本收拢（**禁止分多轮逐页打印通读译文或回看原图**，版式与画面核验留待视觉复核）：

1. **包配置（如有）**：需要整书统一设置 `background` 或 `omit` 时，先调 `pdf.applyPageConfigs` 重打包并单独提交 `files.replaces`（`inheritance_mode: "inherit"`），重读最新 `items` 再调 `collectTranslate` 获取绑定最新 `fp` 的 `itemUpdates`。
2. **定向缝合与异常处理**：按 `collected.boundaryNotes`、`collected.crossPageBreaks` 一次性缝合未闭合的跨页断句、跨页表格归属与残留省略号；脚本快检是否存在整页未译的正文异常页，有则按 `target.pages` 局部重译并并入。
3. **跨页一致性与术语沉淀**：多页文档用脚本快扫高频专名、称谓与标题层级分裂项并就地统一，顺手沉淀术语表候选保存至 `work/pdf/glossary-candidates.json`；合批提交 `items.updates` 后，若任务含术语整理，在 `glossary` 阶段直接沉淀提交该结果，不再重扫全量条目。

# 原稿与条目

## 条目结构与四态处置

正式包展开在 `sources/<file_path>/`（底稿 `source.pdf`，摘要位于 `pdf.json` 的 `digest`）。`items.json` 按原稿页序每页占 1 条（`row_number === page - 1`，`page` 为 1 基原稿页码）。原稿页追踪内容归属，输出页由写回自动分页决定。

|业务处置|工程条目与包配置|写回行为|
|---|---|---|
|输出译稿|`status: "PROCESSED"`，`dst` 写本页完整最终 Markdown|按原页可见尺寸打印；同尺寸、同背景的相邻译稿连续排版，变化时新起一页|
|跨页接管（被合并页）|`status: "PROCESSED"`，`dst: ""`|跳过打印，前后同尺寸、同背景译稿继续连续排版|
|保留原页|`status: "EXCLUDED"`（未处理的 `NONE` 同此）|原页矢量无损直通，结束连续排版|
|省略原页|包配置 `omit: true` 且条目 `status: "EXCLUDED"`|不输出该页，结束连续排版|

- **跨页内容归属**：跨页段落、表格或图注可整体归入其中一页，被接管页提交 `status: "PROCESSED"` + `dst: ""`，确保无遗漏、无重复。
- **包配置（`omit` / `background`）**：统一汇总后由主代理调 `pdf.applyPageConfigs(sourceDir, configs, outputPath)` 重打包，单独按 `project-operation` 的 `files.replaces`（`inheritance_mode: "inherit"`）提交，禁止与 `items.updates` 混批。

## Markdown 译稿与资源规范

每个原页 Markdown 独立编译，支持标题、列表、引用、代码、GFM 表格对齐、提示块（`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`）、KaTeX 公式与页内脚注（`[^id]` 引用与定义留在同原页）。

- **原稿嵌图**：写作 `![译文图注](pdf-image:DIGEST/PAGE/X,Y,WIDTH,HEIGHT)`，坐标取原页旋转后左上角起算的 pt 坐标。`alt` 自动渲染为 `<figcaption>`，**正文严禁另起一行重复写图注**；图表与地图保留必要标记、比例尺和图例，图内待译标签可在图片下方用引用块补充译文；正式译稿只接受原稿区域引用。
- **数据块与 HTML 限制**：HTML 标签按字面显示，排版换行勿用 `<br>`；连续 3 行及以上 `**字段**：...` 会因软换行折叠，改用 `- **字段**：...` 列表或 GFM 表格。
- **页面背景**：`background: { page, x, y, width, height }`（或 `null` 清除）引用本原稿干净装饰区域，按比例覆盖译稿页且不占正文空间；设置前须看图确认无残留文字叠印正文。
- **公式与链接**：行内公式 `$...$`，独立公式单独成行 `$$...$$`，美元货币写 `\$`；公式编译报错按提示位置修正，确需截图时引用清晰原稿区域。链接仅支持 `http(s)://`、`mailto:` 与页内锚点 `#heading-1` 等。

## 已有资产补译与局部重译

已有 PDF 通用包的未译页补译（默认 `NONE`）或指定页重译（目标对象传 `pages: [...]`），直接复用「导入准备」的 `pdf.prepareTranslate` → `batch_llm_request` → `collectTranslate` 流水线；仅纯文本小改时由主代理直接改条目。

# 翻译后检查

译稿提交生效后，调用 `generateFiles()` 并执行源包自带的 `writeback.mjs` 完成一次完整写回（见「写回 PDF」）：

- 写回报错时按页号定位修正对应条目，重新提交并再次写回直至成功，记录 `outputPages`。
- 仅翻译流程只核验写回成功与输出页数，不进入视觉复核；若后续进入「写回与验证」且未改动译稿或包配置，直接复用本次输出的 `result.path` 与 `work/pdf/writeback.json`。

# 写回与验证

## 写回 PDF

审校预览与正式交付共用源包自带的 `writeback.mjs`（按包内 `pdf.json` 核对 npm 依赖版本），`output` 目录须先创建且**每次重跑须使用尚不存在的新输出路径**（或先删除旧预览）：

```js
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateFiles } from '@lg/project';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

const generated = await generateFiles();
const asset = 'book.pdf.generic';
const directory = path.join('sources', asset);
const output = 'work/preview/book-v1.pdf';
await mkdir(path.dirname(output), { recursive: true });

const { build } = await import(pathToFileURL(path.resolve(directory, 'writeback.mjs')).href);
const result = await build({
  directory,
  itemsPath: path.join(generated.writeback.input_path, asset, 'items.json'),
  output,
});
const outputPages = result.outputPages ?? (result.path ? (await pdf.inspect(result.path)).pages.length : 0);
await writeFile('work/pdf/writeback.json', JSON.stringify([{ asset_path: asset, ...result, outputPages }], null, 2));
console.log({ output_path: result.path, outputPages, pages: result.pages?.length ?? 0 });
```

- 整份所有页均省略或为空译稿时返回 `{ path: null, outputPages: 0, pages: [] }`。
- 正式交付文件名去掉资产路径末尾 `.generic`（或按 `pdf.json` 的 `original_file_name` 确认），按 `project-operation` 交付。

## 并行视觉复核

审校、交付验证或用户要求排版精修时执行（尚无对应当前快照的输出 PDF 时，先执行「写回 PDF」保存 `work/pdf/writeback.json`）。同一次完整任务内共享 **1 轮首轮 + 最多 1 次定点复核，严禁第 3 轮看图**；若审校已完成复核且后续未改译稿或包配置，交付直接复用结论。

### 1. 生成复核计划与派发子代理（主代理）

`planReview` 默认 `mode: 'visual'`，仅筛选含嵌图、表格、公式、背景、保留原页或健康探针告警的输出页（跳过纯文本流式页）；用户要求全册逐页精修时传 `{ mode: 'all' }`。`plan.totalPages === 0` 时直接通过。

```js
import { writeFile } from 'node:fs/promises';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

// 定点复核给对应资产项附加 `sourcePages: [...]`（无 `pages` 的旧包传 `reviewPages: [...]`）
const plan = await pdf.planReview('work/pdf/writeback.json');
await writeFile('work/pdf/review-plan.json', JSON.stringify(plan, null, 2));
console.log({
  outputPages: plan.totalOutputPages,
  reviewPages: plan.totalPages,
  skippedPureText: plan.skippedPureTextPages,
  shards: plan.shards.map((s) => `${s.shardId}:${s.pageCount}`),
});
```

一次性调 `subagent({ prompts })` 派发全部 `plan.shards`（`plan.totalPages > 0` 时，哪怕仅 1 片），按以下 4 行样板填参（**勿复述技能规则**）：

```text
先调 read_skill("pdf")，按「并行视觉复核」验收分片 <shardId>（首轮直接调 pdf.loadReviewBatch；优先抓硬缺陷、嵌图裁剪切字与明显漏译，不对正常译文润色）。
输入：<reviewPlan 路径，首轮为 work/pdf/review-plan.json>；目标语言：<语言>；称谓要点：<要点>。
产物：逐批调 pdf.writeReviewBatch 追加至 ${ws.workDirectory}/review-result.jsonl。
仅回报完成状态、产物路径与精简统计。
```

### 2. 逐批核验与问题分级（子代理）

1. **首批拉取**：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

const batch = await pdf.loadReviewBatch(planPath, shardId, 0, await ws.readDataset('items'), `${ws.workDirectory}/pages`);
console.log({ shardId, totalBatches: batch.totalBatches });
console.log(batch.compactText);
await Promise.all(batch.imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批写盘并拉取下一批**（需核对原页裁剪时按原页 pt 坐标调 `pdf.renderPage(sourcePdf, { page, region }, outFile)` 后 `ws.emitImage`——省略 `scale` 自动满格 `1600 px`，`region.page` 须与 `page` 一致，严禁无 `outFile` 直接打印原始字节；末批返回 `null` 即结束）：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

await pdf.writeReviewBatch(planPath, shardId, `${ws.workDirectory}/review-result.jsonl`, {
  reviewedPages: [1, 2],
});
const next = await pdf.loadReviewBatch(planPath, shardId, nextIndex, await ws.readDataset('items'), `${ws.workDirectory}/pages`);
if (next) {
  console.log(next.compactText);
  await Promise.all(next.imageFiles.map((f) => ws.emitImage(f)));
}
```

复核批次 `record` 字段（无记录的可选字段整键省略）：

|字段|必填|结构与约束|
|---|---|---|
|`reviewedPages`|是|已核输出页码数组，如 `[1, 2, 3, 4]`|
|`itemUpdates`|否|`[{ page?, item_id?, status?, dst? }]`；优先带原稿 `page` 与完整修正 `dst`/`status`|
|`pageConfigs`|否|`[{ page, omit?, background? }]`；`omit: true` 不得与同页 `PROCESSED` 并存|
|`acceptedMinor`|否|放行的轻微版式瑕疵简述字符串数组|
|`unresolved`|否|`[{ outPage?, page?, issue }]`；受字体限制或待主代理仲裁项|

保留原页（`ORIGINAL`）一扫确认无误漏即放行；优先修硬缺陷，**严禁为软瑕疵反复返工**：

|级别|观察到的问题|处理动作|
|---|---|---|
|硬缺陷|方框、缺字或公式异常|查对应原稿页并修正 `dst`；受字体限制时记 `unresolved` 注明位置|
|硬缺陷|表格过宽、裁切、列错位或扫描表符号串格|对照原页修正表格数据，过宽时按语义拆分并补表头|
|硬缺陷|嵌图裁剪切字/歪框、图注重复或明显漏译|按输出画面与原页修正 `pdf-image:` 坐标、跨页归属或补译|
|硬缺陷|背景文字叠印或遮挡正文|经 `pageConfigs` 重选干净 `background` 或设 `null` 移除|
|软瑕疵|标题孤悬、图注轻度跨页分离、局部留白偏多、未补图内标注译文引用块|首轮可顺手微调，可放行项记 `acceptedMinor`，不触发多轮返工|

### 3. 收拢修复与定点复核（主代理）

调 `pdf.mergeReview(reviewPlanPath, resultFiles, items)` 补齐 `missingPages`、仲裁冲突并合批提交（含 `pageConfigsByAsset` 时同样先提交 `files.replaces`，重读最新 `items` 再调 `mergeReview` 提交 `itemUpdates`），按改动分流收口：

|本轮改动情形|收口与看图动作|
|---|---|
|无改动，或仅纯文字小改|无改动沿用当前产物；纯文字小改重跑 `writeback.mjs` 编译无报错即通过，不再看图|
|改动嵌图裁剪、表格拆分、`background` 或修复硬缺陷|重跑 `writeback.mjs` 更新 `work/pdf/writeback.json`，给改动资产附加 `sourcePages` 后调 `pdf.planReview`（保存至新路径如 `work/pdf/review-recheck-plan.json`）派发**最多 1 次**定点复核；若有收口修改，再跑一次 `writeback.mjs` 确认无错并更新 `outputPages`|

- **收口边界**：定点复核后仍受字体或自动分页限制的局部瑕疵保持现状并记入汇报；看图或打印宿主失败时保留工作材料，如实说明未覆盖范围。
- **定向精修**：用户明确要求精修特定页面时，围绕指定页段传 `sourcePages`（旧包传 `reviewPages`）执行并定点复核，不受全册首轮限制，仍避免反复拉锯。

# 交付说明

- **仅单语交付**：PDF 仅交付单语；用户明确要求双语对照时，须在译稿排版阶段将原文与译文编排进同一份译稿。
- **预览边界**：内部预览 PDF 默认不提供下载链接；用户明确要求查看时提供并标明“排版预览”。
- **汇报要点**：
  - 交付路径、原稿页数、输出页数及各处置统计（译稿、空译稿接管、保留原页、省略原页、未决）
  - 批量识译与视觉复核覆盖范围（续跑次数、分级视觉复核页数与跳过纯文本页数、定点复核页数）、修复的硬缺陷与保留的轻微版式瑕疵
  - 剩余限制或未决事项（缺字位置、未看图范围、整份无输出页等）
  - **精修提示**：针对特定页面的进一步排版精修（如反复微调分页衔接、标题孤悬或图注位置）耗时较长且收益不确定，需要时请指定页面或问题提出
