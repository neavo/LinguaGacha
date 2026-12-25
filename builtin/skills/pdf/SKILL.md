---
name: pdf
description: 翻译、审校、分析、修改 PDF 文件前必须加载
---

内置解析器不识别 PDF，原稿经 `generic-package` 封装为 `.generic` 资产进入工程。处理 PDF 通用包时同时加载 `generic-package`；脚本统一从 `@lg-skill/pdf/scripts/pdf.mjs` 导入（自定义覆盖须保留同包全部 `.mjs` 与 `print.css`）。

技能加载后提醒用户使用「GPT/Gemini」等视觉能力较强的模型以获得更佳效果。

阶段例外：

- **翻译**：跳过 `batch_item_translation` 与主代理逐组串行翻译，统一按「原稿与条目 → 并行视觉翻译」派发并行 `subagent` 完成看图翻译与离线校验，主代理收拢后合批提交（仅纯文本微调时由主代理直接改条目）。
- **审校与交付复核**：跳过 `translation` 的纯文本分散采样循环；纯文本一致性与跨页断句在翻译收拢时一次性缝合，视觉复核统一在「写回与验证 → 并行视觉复核」派发并行 `subagent` 执行（默认仅核特殊版面元素与异常告警页，上限 1 轮首轮 + 最多 1 次定点复核）。

# 来源调查

按材料形态确定处理入口：

|材料形态|识别特征|处理入口|
|---|---|---|
|原始 `.pdf` 文件|上传目录或本机 `.pdf` 文件，不属于内置解析器范围|按「导入准备」提取页面并封包为 `.generic`|
|正式 PDF 通用包|`.generic` 资产，展开目录含 `source.pdf`、`pdf.json`、`writeback.mjs` 与非空 `items.json`|直接翻译、审校、修改或写回|
|旧版静态迁移包|`.generic` 资产，展开目录含 `legacy-pdf.json` 且 `items.json` 为空数组 `[]`|先读取 [旧版 PDF 迁移指南](references/migration.md) 完成转换与旧译稿回填|

依赖就绪后，调 `pdf.inspect(source)` 读取原稿摘要（`digest`）、页数、尺寸、旋转、页码标签和内嵌文字；疑似扫描页或需预估体裁时，用 `pdf.renderPage(source, { page })` 抽样看代表页。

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

## 准备与封包

调 `pdf.prepareAndPack(source, output)` 读取一次原稿并封装 `.generic` 包（内置 `source.pdf`、`items.json`、`pdf.json`、`README.md` 与写回脚本），将返回的 `output_path` 交回 `project-operation` 识别与提交：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';
console.log(await pdf.prepareAndPack('uploads/book.pdf', 'work/book.pdf.generic'));
```

- 无内嵌文字页与同文档重复页会自动附加 `[PAGE N - NO TEXT]` 或 `[PAGE N - DUPLICATED PAGE]` 防冲突占位标识；**译稿 `dst` 严禁翻译或复制这类标识**。
- 更换底稿 PDF 时必须重新封包并按「更新文件」提交；摘要变化会使旧 `pdf-image:DIGEST/...` 引用失效。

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

- **原稿嵌图**：写作 `![译文图注](pdf-image:DIGEST/PAGE/X,Y,WIDTH,HEIGHT)`，坐标取原页旋转后左上角起算的 pt 坐标（参考批次输出的 `imageBlocks` 与原页尺寸）。`alt` 会自动渲染为 `<figcaption>`，**正文严禁另起一行重复写图注**；图表与地图保留必要标记、比例尺和图例，图内待译文字另行补充译文；正式译稿只接受原稿区域引用。
- **数据块与换行**：连续多行 `**字段**：...` 在 Markdown 中会因软换行折叠为单段文字墙，改用 `- **字段**：...` 无序列表或段落空行分隔。
- **页面背景**：`background: { page, x, y, width, height }`（或 `null` 清除）引用本原稿干净装饰区域，按比例覆盖译稿页且不占正文空间；设置前须看图确认无残留文字叠印正文。
- **公式与链接**：行内公式 `$...$`，独立公式单独成行 `$$` 块，美元货币写 `\$`；公式编译报错按提示位置修正，确需截图时引用清晰原稿区域。链接仅支持 `http(s)://`、`mailto:` 与页内标题锚点 `#heading-1` 等；HTML 标签按字面显示。

## 并行视觉翻译（主 / 子代理分工）

### 1. 生成计划与派发子代理（主代理）

加载 `writing-guide` 与 `writing-guide/references/translation.md`，调 `pdf.planTranslate` 秒级生成分片计划并保存至 `work/pdf/translate-plan.json`：

```js
import { writeFile } from 'node:fs/promises';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

// 局部翻译或重译可传 `pages: [1, 2, ...]`；全量待译省略 `pages` 默认取 `NONE`
const plan = await pdf.planTranslate([{ asset_path: 'book.pdf.generic' }], await ws.readDataset('items'));
await writeFile('work/pdf/translate-plan.json', JSON.stringify(plan, null, 2));
console.log({ totalPages: plan.totalPages, shards: plan.shards.map((s) => `${s.shardId}:${s.pageCount}`) });
```

一次性调 `subagent({ prompts })` 派发全部 `plan.shards`（哪怕仅 1 片），按以下 4 行样板填参（**勿复述技能规则**）：

```text
先调 read_skill("pdf") 与 read_skill("writing-guide")，按「并行视觉翻译」完成分片 <shardId>（首轮直接调 pdf.loadBatch）。
输入：work/pdf/translate-plan.json；目标语言：<语言>；体裁与称谓要点：<要点>。
产物：逐批调 pdf.writeBatch 追加至 ${ws.workDirectory}/translate-result.jsonl。
仅回报完成状态、产物路径、跨分片边界提示与精简统计。
```

### 2. 逐批看图、即时校验与落盘（子代理）

1. **首批拉取**（单脚本读首批图文与工程背景）：

```js
import { readFile } from 'node:fs/promises';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

const batch = await pdf.loadBatch(planPath, shardId, 0, await ws.readDataset('items'), `${ws.workDirectory}/pages`);
console.log({ shardId, totalBatches: batch.totalBatches, glossary: (await ws.readDataset('glossary')).length });
console.log((await readFile('project-knowledge.md', 'utf8').catch(() => '')).slice(0, 800));
console.log(batch.compactText);
await Promise.all(batch.imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批写盘并拉取下一批**（`writeBatch` 离线校验公式、链接、`pdf-image:` 坐标与占位符，报错则原地修正再写；末批返回 `null` 即结束）：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

await pdf.writeBatch(planPath, shardId, `${ws.workDirectory}/translate-result.jsonl`, {
  entries: [{ page: 1, status: 'PROCESSED', dst: '# 译文正文...' }],
});
const next = await pdf.loadBatch(planPath, shardId, nextIndex, await ws.readDataset('items'), `${ws.workDirectory}/pages`);
if (next) {
  console.log(next.compactText);
  await Promise.all(next.imageFiles.map((f) => ws.emitImage(f)));
}
```

翻译批次 `record` 字段（无记录的可选字段整键省略）：

|字段|必填|结构与约束|
|---|---|---|
|`entries`|是|`[{ page, status, dst? }]`；`PROCESSED` 必传 `dst`（跨页接管传 `""`），`EXCLUDED`/`NONE` 不得带非空 `dst`|
|`pageConfigs`|否|`[{ page, omit?, background? }]`；`omit: true` 不得与同页 `PROCESSED` 并存|
|`boundaryNotes`|否|跨分片边界衔接提示字符串数组，如 `["p.8 末尾表格延续至 p.9"]`|
|`unresolved`|否|`[{ page, issue }]`；缺决定性事实置 `NONE` 时登记|

- **看图门闩**：
  - 每页常规只看 `loadBatch` 生成的整页图 1 次。
  - 仅小字、密集表格或图注辨认不清时，才局部放大确认 1 次：`const { path: cropPath } = await pdf.renderPage(sourcePdf, { page, region }, `${ws.workDirectory}/crop.png`); await ws.emitImage(cropPath);`（省略 `scale` 自动满格 `1600 px`，严禁直接打印无 `outFile` 时的原始字节）。
  - 裁剪坐标取自原页 pt（非 `ws.emitImage` 像素尺寸），`region.page` 须与 `page` 一致，保留完整行、图例与图注。
- **翻译覆盖与续批**：覆盖正文、标题、列表、表格、数字、单位、图注、注释与引用；确认无需翻译页置 `EXCLUDED`。遇超长单页续文提示时，待末批读完再写该页；后批发现跨页合并时，可在同结果文件后行重写前页新译稿覆盖旧行。

### 3. 收拢、边界缝合与合批提交（主代理）

收集全部已落盘的 `${work_dir}/translate-result.jsonl`（含中断/超轮子代理已完成的前序批次），调 `pdf.mergeResults(planPath, resultFiles, items)`：

1. **补漏与冲突**：有 `missingPages` 时，仅将缺失页传给 `planTranslate` 的 `pages` 重派补齐（不重翻已完成页）；仲裁 `itemConflicts` / `issues` / `unresolved`；确认保留原页的封面、插图或版权页一并置 `EXCLUDED`，避免残留 `NONE`。
2. **跨页断句与一致性**：按 `boundaryNotes` 与 `crossPageBreaks` 一次性缝合未闭合的跨原页断句和残留省略号；多片时纯文本快扫一遍跨分片专名与标题层级分裂项并就地统一。
3. **合批提交**：
   - 有 `pageConfigsByAsset` 时：先逐资产调 `pdf.applyPageConfigs` 重打包并单独提交 `files.replaces`（`inheritance_mode: "inherit"`），生效后重读最新 `items` 再调 `pdf.mergeResults` 取绑定最新 `fp` 的 `itemUpdates` 提交。
   - 无包配置变更时：直接提交 `merged.itemUpdates`。

# 翻译后检查

译稿提交生效后，调用 `generateFiles()` 并执行源包自带的 `writeback.mjs` 完成一次完整写回（见「写回 PDF」）：

- 写回报错时按页号定位修正对应条目，重新提交并再次写回直至成功，记录 `outputPages`。
- 仅翻译流程只核验写回成功与输出页数，不进入视觉复核；若后续进入「写回与验证」且未改动译稿或包配置，可直接复用本次输出的 `result.path` 与 `work/pdf/writeback.json`。

# 写回与验证

## 写回 PDF

审校预览与正式交付共用源包自带的 `writeback.mjs`（按包内 `pdf.json` 核对 npm 依赖版本），`output` 目录须先创建且目标文件尚不存在：

```js
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateFiles } from '@lg/project';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

const generated = await generateFiles();
const asset = 'book.pdf.generic';
const directory = path.join('sources', asset);
const output = 'work/preview/book.pdf';
await mkdir(path.dirname(output), { recursive: true });

const { build } = await import(pathToFileURL(path.resolve(directory, 'writeback.mjs')).href);
const result = await build({
  directory,
  itemsPath: path.join(generated.writeback.input_path, asset, 'items.json'),
  output,
});
const outputPages = result.outputPages ?? (result.path ? (await pdf.inspect(result.path)).pages.length : 0);
const writebackEntry = { asset_path: asset, ...result, outputPages };
await writeFile('work/pdf/writeback.json', JSON.stringify([writebackEntry], null, 2));
console.log({ output_path: result.path, outputPages, pages: result.pages?.length ?? 0 });
```

- 整份所有页均省略或为空译稿时返回 `{ path: null, outputPages: 0, pages: [] }`。
- 正式交付文件名去掉资产路径末尾 `.generic`（或按 `pdf.json` 的 `original_file_name` 确认），按 `project-operation` 交付。

## 并行视觉复核

审校、交付验证或用户要求排版精修时执行（尚无对应当前快照的输出 PDF 时，先按「写回 PDF」生成预览并保存 `work/pdf/writeback.json`）。同一次完整任务内，审校与交付验证共享 **1 轮首轮 + 最多 1 次定点复核，严禁第 3 轮看图**；若审校阶段已完成复核且后续未改译稿或包配置，交付直接复用结论。

### 1. 生成复核计划与派发子代理（主代理）

`planReview` 默认 `mode: 'visual'`，仅筛选含嵌图、表格、公式、背景、保留原页或健康探针告警的输出页（跳过纯文本流式页）；用户要求全册逐页精修时可传 `{ mode: 'all' }`。若 `plan.totalPages === 0`，直接跳过看图通过。

```js
import { writeFile } from 'node:fs/promises';
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

// 首轮直接传入写回清单路径；定点复核给对应资产项附加 `sourcePages: [...]`（无 `pages` 的旧包传 `reviewPages: [...]`）
const plan = await pdf.planReview('work/pdf/writeback.json');
await writeFile('work/pdf/review-plan.json', JSON.stringify(plan, null, 2));
console.log({
  outputPages: plan.totalOutputPages,
  reviewPages: plan.totalPages,
  skippedPureText: plan.skippedPureTextPages,
  shards: plan.shards.map((s) => `${s.shardId}:${s.pageCount}`),
});
```

一次性调 `subagent({ prompts })` 派发全部 `plan.shards`（`plan.totalPages > 0` 时，哪怕仅 1 片），按以下 4 行样板填参：

```text
先调 read_skill("pdf")，按「并行视觉复核」验收分片 <shardId>（首轮直接调 pdf.loadBatch；优先抓硬缺陷与明显漏译，不对正常译文润色）。
输入：<reviewPlan 路径，首轮为 work/pdf/review-plan.json>；目标语言：<语言>；称谓要点：<要点>。
产物：逐批调 pdf.writeBatch 追加至 ${ws.workDirectory}/review-result.jsonl。
仅回报完成状态、产物路径与精简统计。
```

### 2. 逐批核验与问题分级（子代理）

1. **首批拉取**（单脚本完成）：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

const batch = await pdf.loadBatch(planPath, shardId, 0, await ws.readDataset('items'), `${ws.workDirectory}/pages`);
console.log({ shardId, totalBatches: batch.totalBatches });
console.log(batch.compactText);
await Promise.all(batch.imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批写盘并拉取下一批**（需核对原页裁剪时按 `imageBlocks` 坐标调用 `pdf.renderPage(sourcePdf, { page, region }, outFile)`；末批返回 `null` 即结束）：

```js
import * as pdf from '@lg-skill/pdf/scripts/pdf.mjs';

await pdf.writeBatch(planPath, shardId, `${ws.workDirectory}/review-result.jsonl`, {
  reviewedPages: [1, 2],
});
const next = await pdf.loadBatch(planPath, shardId, nextIndex, await ws.readDataset('items'), `${ws.workDirectory}/pages`);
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
|硬缺陷|表格过宽、裁切或列错位|保持数据对应，按语义拆分表格并补表头|
|硬缺陷|嵌图裁剪缺项、图注错位或明显漏译|对照原页修正 `pdf-image:` 坐标、跨页归属或补译|
|硬缺陷|背景文字叠印或遮挡正文|经 `pageConfigs` 重选干净 `background` 或设 `null` 移除|
|软瑕疵|标题孤悬、图注轻度跨页分离、局部留白偏多|首轮可顺手微调，可放行项记 `acceptedMinor`，不触发多轮返工|

### 3. 收拢修复与定点复核（主代理）

调 `pdf.mergeResults(reviewPlanPath, resultFiles, items)` 补齐 `missingPages`、仲裁冲突并合批提交（含 `pageConfigsByAsset` 时同样先提交 `files.replaces`，重读最新 `items` 再调 `mergeResults` 提交 `itemUpdates`），按改动分流收口：

|本轮改动情形|收口与看图动作|
|---|---|
|无改动，或仅纯文字小改|无改动沿用当前产物；纯文字小改重跑 `writeback.mjs` 编译无报错即通过，不再看图|
|改动嵌图裁剪、表格拆分、`background` 或修复硬缺陷|重跑 `writeback.mjs` 更新 `work/pdf/writeback.json`，给改动资产附加 `sourcePages` 后调 `pdf.planReview`（保存至新路径如 `work/pdf/review-recheck-plan.json`）派发**最多 1 次**定点复核；若有收口修改，再跑一次 `writeback.mjs` 确认无错并更新 `outputPages`|

- **收口边界**：定点复核后仍受字体或自动分页限制的局部瑕疵保持现状并记入汇报；看图或打印宿主失败时保留工作材料，如实说明未覆盖范围。
- **定向精修**：用户明确要求精修特定页面时，围绕指定页段传 `sourcePages`（旧包传 `reviewPages`）执行并定点复核，不受全册首轮限制，但仍避免反复拉锯。

# 交付说明

- **仅单语交付**：PDF 仅交付单语；用户明确要求双语对照时，须在译稿排版阶段将原文与译文编排进同一份译稿。
- **预览边界**：内部预览 PDF 默认不提供下载链接；用户明确要求查看时提供并标明“排版预览”。
- **汇报要点**：
  - 交付路径、原稿页数、输出页数及各处置统计（译稿、空译稿接管、保留原页、省略原页、未决）
  - 并行翻译与视觉复核覆盖范围（分片数、分级视觉复核页数与跳过纯文本页数、定点复核页数）、修复的硬缺陷与保留的轻微版式瑕疵
  - 剩余限制或未决事项（缺字位置、未看图范围、整份无输出页等）
  - **精修提示**：针对特定页面的进一步排版精修（如反复微调分页衔接、标题孤悬或图注位置）耗时较长且收益不确定，需要时请指定页面或问题提出
