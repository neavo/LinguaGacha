---
name: image
description: 翻译、审校、分析、修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产在各阶段的处理方法。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入（自定义覆盖须保留同包全部 `.mjs` 与 `.py` 文件）；已有资产维护与旧包无损迁移按需读取 [维护与迁移指南](references/migration.md)。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

阶段例外：

- **导入准备**：新图在导入准备中按单页「参考大图 + 切片图集」经 `batch_llm_request` 一步完成剪枝、识字与翻译，入库后直接回填译文，跳过 `batch_item_translation`。
- **术语、审校与视觉 QA**：新图已在导入准备完成跨页译名统一时，`glossary` 直接沉淀该结果，`translation` 审校仅处理客观 `warnings`，均跳过纯文本分散采样循环（已有 `.image` 资产按 `translation` 常规翻校）；成图视觉 QA 统一在「写回与验证」执行（仅纯文本翻校时不自动成图，要求生成/交付译图或核查排版成图效果时进入「写回与验证」）。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序：

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批整体封为一个 `.image` 资产（单图亦封包），不扫描游戏其余图片|
|当前格式 `.image`|直接翻校或写回；需编辑且缺准备目录时按 [维护与迁移指南](references/migration.md) 展开|
|非空补丁缺 `patch.mask` 或含 `backgroundColor` 的旧包|按 [维护与迁移指南](references/migration.md) 在工作区无损转换，核对后切换资产|

- **格式与透明底**：支持静态 PNG/JPEG/WebP/BMP/AVIF 与单帧 GIF（不支持动图）；保留原格式与透明通道，未改页原字节直通；参考图、QA 与定位图以棋盘格显透明底。
- **阅读方向与双页**（仅凭来源、目录/文件名与尺寸判断，不提前看图）：
  - 明确分镜顺序时记 `readingDirection`（`'rtl'` 右向左、`'ltr'` 左向右；日漫单行本默认 `'rtl'`，美/法/韩漫或条漫按实际取 `'ltr'`）；独立图、UI 或混向时省略。
  - 已定 `readingDirection` 且文件名标合页（如 `012-013.jpg`），或目录/命名标双页且 `W/H >= 1.5` 时，将 `relativePath` 记入 `spreads`。

# 导入准备

## 环境与设备

首次扫描、消字、成图或定位前，在独立 `workspace_run` 检查缺口（仅成图或定位省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';
console.log({ missingPip: uv.missing(image.PIP_DEPENDENCIES), missingModels: image.missing_models() });
```

- **补齐缺口**：先告知用户待更新的共享依赖与模型（全套约 108 MB，跨工程复用），再在独立调用中只补缺项（`await uv.run(['add', ...missingPip])`、`await image.prepare_models()`），从**下一次** `workspace_run` 生效。
- **设备与降级**：默认自动选独显/macOS GPU 或 CPU（内部管理不可重入 `gpu` 租约，故障自动降级 CPU 并按 `runtime.fallback` 说明）；仅指定或排障时强制 CPU（`scan(sources, scanDir, 'cpu')`，其余传 `{ device: 'cpu' }`）。

## 1. 几何扫描与请求打包

按作品或交付范围分批，构造单段资产主名 `name`（不含 `/`）与自然页序 `sources`（`{ path, relativePath }`，POSIX 路径、保留扩展名）。加载 `writing-guide` 与 `writing-guide/references/translation.md`（既有术语、称谓或特殊翻译范围精简填入 `context`），同轮完成扫描、请求打包并保存 `work/image/import-plan.json`；**禁止重扫**（会改变 `pageId`）。

```js
import { writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const naturalSort = (a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true });
const batches = [{ name: 'book', sources: [...sources].sort(naturalSort), readingDirection: undefined, spreads: [] }];
const scans = [];
for (const b of batches) {
  scans.push({ name: b.name, readingDirection: b.readingDirection, spreads: b.spreads, scan: await image.scan(b.sources, `work/image/${b.name}/scan`) });
}
const meta = await ws.readDataset('project_meta');
const session = await image.prepareRecognize(scans, 'work/image/recognize', { targetLanguage: meta.target_language, context: '' });
await writeFile('work/image/import-plan.json', JSON.stringify({ scans }, null, 2));
console.log({ totalPages: session.totalPages, skipped: session.skippedEmptyPages, probeFile: session.probeFile, requestFile: session.requestFile });
```

- `session.totalPages === 0`（全册零候选页）时跳过识图，直接以空选区 `[]` 封包。

## 2. 单页并发识图兼翻译

调用 `batch_llm_request({ model_usage: 'agent', thinking_downgrade: true, request_file })`：

1. **探针与并发**：`session.probeFile !== null` 时先跑探针并调 `await image.collectRecognize('work/image/recognize', probeResultFile)` 预检；通过后再跑 `session.requestFile`，汇总全部 `result_file` 调 `collectRecognize`。
2. **结果处置**：
   - `noImage === true`（纯文本模型或通道拒图）或用户停止：立即中止并如实报告。
   - `retryFile !== null`：用 `retryFile` 仅重跑失败页并追加重收（最多续跑 2 次）；仍失败的个别页按 `failedPages[].refFile` 与 `sheetFiles` 局部看图补齐或记因，不重跑成功页。
   - `complete === true`：进入下一步。

## 3. 一致性拧齐、消字封包与回填

1. **跨页一致性**（多页时）：纯文本扫查 `collected.batches` 全语种专名、称谓与标点（`……` vs `...`）分裂项并就地统一 `dst`；要求术语表时同步提交 `glossary`。
2. **消字与封包**：按 `import-plan.json` 与 `collected.batches[i].selected`（零候选页传 `[]`）调 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`（`options` 可选 `{ readingDirection, spreadPageIds, device }`；`spreads` 按 `scan.pages` 映射为 `spreadPageIds`，未命中报错），保留 `scan.directory` 与返回的 `directory`（`preparedDir`）至交付完成。
3. **提交资产**：核对 `packed.pages` 与来源页数一致后，按 `project-operation` 单独提交 `files.creates`（更新走 `files.replaces`）。
4. **回填工程条目**：资产提交生效后重读 `items`，调 `image.buildImportUpdates(packedBatches, collected, items)`（`packedBatches` 项含 `{ name, asset_path, directory }`），确认 `stats.unmatched === 0` 且 `stats.mismatched === 0` 后提交 `items.updates`（选中条目设为 `PROCESSED`；保留已继承非空译文，其余写入本轮 `dst`）。

# 原稿与条目

工程仅导入当前版式（备用整泡/子格留包内，`row_number` 为包内 `items.json` 0 基位置，可能不连续）。

**内容取舍**（识图、审校与 QA 共用；独立封面、UI 或用户明确指定范围时以用户要求为准）：

|类型|处置|范围|
|---|---|---|
|气泡 / 规则框（`bubble`）|默认翻译|对白、独白、心声、旁白框、人物简介、梗概及框内标题；跳过纯拟声/装饰字与误检|
|无框（`unframed`）|默认不译|艺术字（拟声、氛围词、标题、招式名）、背景装饰字（包装、招牌、海报、界面等）、出版杂项与误检均保留原图；**仅精选**常规字体的剧情旁白、心理活动与低语吐槽，拿不准不译|

- **文本与排版**：默认自动折行，仅框内标题或宣传框需固定分行时用 `\n`（竖排单 `\n` 换列对齐上缘、`\n\n` 空列拆组）；保留有效空格，不用空格代标点或换行；`PROCESSED` 空译文仅消字；省略号统一 `……`，句末无句逗号不补，竖排连续问叹号正常输入。

# 写回与验证

## 1. 首轮 QA 成图与计划

提交全部工程变更（若含审校要求，此步先收敛客观 `warnings`），同轮获取写回快照、渲染首轮 QA 图（每次用新输出目录）并保存 `work/image/qa-plan.json`：

```js
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateFiles } from '@lg/project';
import * as image from '@lg-skill/image/scripts/image.mjs';

const { writeback } = await generateFiles();
const targets = [];
for (const asset of writeback?.files ?? []) {
  if (!/\.image$/iu.test(asset)) continue;
  targets.push({
    asset_path: asset,
    ...(await image.render({
      asset_path: asset, source: path.resolve('sources', asset),
      input: path.resolve(writeback.input_path, asset, 'items.json'),
      output: path.resolve('work/image/qa', asset), mode: 'qa',
    })),
  });
}
const qaPlan = image.planQa(targets);
await writeFile('work/image/qa-plan.json', JSON.stringify(qaPlan, null, 2));
console.log({ mode: qaPlan.mode, pages: qaPlan.totalPages, shards: qaPlan.shards.map((s) => s.shardId) });
```

|目的|`render` 选项|返回目录|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 与临时字号|`output_path`、`bilingual_output_path`|

- **路径与报告**：返回路径**均为目录**，看图只传 `readQaShard` 的 `imageFiles`（条漫已切段）；先读 `report.path`（`summary.originals` 含保留与失败回退；`smallFontCount` / `extremeSmallFontCount` 对应低字号与 `EXTREME_SMALL`）。

## 2. 全册轻量化 QA

### 分流与派发

|模式|执行方与参数|后续步骤|
|---|---|---|
|`qaPlan.mode === 'direct'`|主代理直查：`shardId = 'direct'`，`outFile = 'work/image/qa-progress.jsonl'`|「合批提交」|
|`qaPlan.mode === 'subagents'`|一次性调 `subagent({ prompts })` 派发全部 `qaPlan.shards`，`outFile = `${ws.workDirectory}/qa-result.jsonl``|「收拢与强制闭环」|

子代理 `prompt` 按以下 4 行样板填参（**勿复述技能规则，勿禁用 `packageRepairs`**）：

```text
先调 read_skill("image")，按「全册轻量化 QA」验收分片 <shardId>（按「内容取舍」核查硬伤与正文漏译，不对正常译文润色）。
输入：work/image/qa-plan.json；目标语言：<语言>；称谓要点：<要点>。
产物：逐批追加至 ${ws.workDirectory}/qa-result.jsonl；轻量改包写 packageRepairs，需画多边形/补录/重划格界记 unresolved。
仅回报完成状态、产物路径与精简统计。
```

### 逐批看图与增量落盘

1. **首批合并**（单脚本读分片、工程资料并输出首批图文）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const shard = image.readQaShard('work/image/qa-plan.json', shardId, await ws.readDataset('items'));
console.log({ shardId: shard.shardId, batches: shard.batches.length, unbound: shard.unboundEntries, glossary: (await ws.readDataset('glossary')).length });
console.log((await readFile('project-knowledge.md', 'utf8').catch(() => '')).slice(0, 800));
console.log(shard.batches[0].compactText);
await Promise.all(shard.batches[0].imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批推进**（每批同脚本追加 1 行 JSONL 并输出下一批，末批写完即结束）：

```js
import { appendFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

await appendFile(outFile, JSON.stringify({ reviewedPages: ['book/01.jpg'] }) + '\n');
const next = image.readQaShard('work/image/qa-plan.json', shardId, await ws.readDataset('items')).batches[nextIndex];
if (next) {
  console.log(next.compactText);
  await Promise.all(next.imageFiles.map((f) => ws.emitImage(f)));
}
```

- **看图门闩**：每页仅看 1 次，总看图次数 `<= shard.batches.length`（`imageFiles` 为空为续传文字，勿重发图）；禁读包内底层目录、扫描中间文件或脚本源码，禁裁剪缩放或联网查原文；子代理不调 `inspectPage` / `inspectGroup`。

JSONL 每行对象字段（`reviewedPages` 必填，无记录的可选字段直接省略）：

```json
{"reviewedPages":["book/01.jpg"],"itemUpdates":[{"item_id":12,"dst":"修正译文","status":"PROCESSED","reason":"漏字"}],"packageRepairs":[{"asset_path":"book.image","action":"setTextColors","params":[{"pageId":"<完整UUID>","regionId":"r0002","textColor":[255,255,255]}]}],"acceptedMinor":["book/01.jpg r0003 轻微碰边"],"unresolved":[{"asset_path":"book.image","pageId":"<完整UUID>","path":"book/01.jpg","regionId":"r0005","issue":"消字残笔需扩掩码"}]}
```

|字段|结构与约束|
|---|---|
|`reviewedPages`|已核页面路径数组，如 `["book/01.jpg"]`|
|`itemUpdates`|`[{ item_id, dst?, status?, reason? }]`|
|`packageRepairs`|轻量改包 `[{ asset_path, action, params, postTranslations? }]`（`postTranslations` 为 `[{ message, dst, status? }]`），见下方动作约束|
|`acceptedMinor`|放行轻微瑕疵简述数组|
|`unresolved`|`[{ asset_path, pageId, path, regionId, issue }]`（需画多边形、补录或重划格界；`regionId` 填真实单号，禁逗号拼接，仅漏检新建填空串 `""`）|

- **`packageRepairs` 动作约束**（各元素均须含完整 `pageId` 与真实 `regionId`）：
  - `splitBubble` / `mergeBubble`：`params` 为单对象 `{ pageId, regionId }`。
  - `editRegions`（仅纯补消字 `erase`）、`setFontSizes`（`fontSize`）、`setAngles`（`angle`）、`setTextColors`（`textColor`）：`params` 为对象数组。

### 判定与放行标准

沿用「内容取舍」同一标准，逐泡对齐左原图与右译图，结合页眉、`ERR=` 与 `EXTREME_SMALL` 判定：

|画面观察|判定与处理|
|---|---|
|青细框（原图保留）|仅已有 `.image` 或确认误排时核实；新图剪枝项默认合理，不借邻近框补字|
|黄粗框 `translation_incomplete` / `EXTREME_SMALL`|缺译文补译或设 `EXCLUDED`；`EXTREME_SMALL` 排查串框、过长或误框，对应精简、修包或 `EXCLUDED`|
|红粗框 `erase_failed` / `layout_no_fit`|`erase_failed` 补消字（属不译项直接设 `EXCLUDED`；需扩掩码直查修包、子代理记 `unresolved`）；`layout_no_fit` 先精简或调断行，仍不足再分格或定字号|
|右图无标记译文区|属不译项或无框消嵌明显损画且非核心正文，直接设 `EXCLUDED` 还原原图；吸收邻区无框设 `PROCESSED` 且 `dst: ''`；命中硬伤对应修正|
|左图未译且右图无标记|不译项视为阶段一主动保留，**不算漏检、不记 `unresolved` 或 `acceptedMinor`**；仅漏译气泡正文或应译无框剧情正文时，直查补录、子代理记 `unresolved`（`regionId: ""`）|

- **必须修复（禁入 `acceptedMinor`）**：漏译应译正文、串页串框、未擦原字、跨框线、多泡合排、LOGO 擦毁叠字、彩底融色、`EXTREME_SMALL`、黄红框及明显残笔/误擦。
- **允许放行（可记入 `acceptedMinor`）**：不影响辨读的轻微碰边、轻微角度/色差偏差及细小网点瑕疵。

### 收拢与强制闭环

对 `status === 'completed'` 项的结果文件调 `image.mergeQa('work/image/qa-plan.json', resultFiles)`：

- **`complete === true`**：免重看首轮图，核对跨分片称谓一致后进入「合批提交」。
- **`complete === false`（禁跳过破损项交付）**：
  - 异常分片或 `missingPages` 非空：仅重派失败分片或补查缺页。
  - `itemConflicts` / `issues` 非空：仅对争议项修正或看对应对照图仲裁。
  - `unresolved` 非空：主代理逐条按「修复资产」闭环；确属难修且收益极低的区域设为 `EXCLUDED` 还原干净原图并在交付列明，严禁留擦损叠字。
  - 通道拒图或用户停止：停止看图 QA 并如实报告未覆盖范围。

## 3. 合批提交与资产修复

### 合批提交

按序执行（跳过无变更步，每次写后重读快照）：

1. 将 `itemUpdates` 绑定最新 `fp` 提交 `items.updates`。
2. 同资产全部改包完成后，按 `project-operation` 单独提交 `files.replaces`（`inheritance_mode: 'inherit'`），记录 `repairedPages = [{ asset_path, pageId }]`。
3. 核对继承回执，应用 `postTranslations` 补译待译条目后提交 `items.updates`。

### 修复资产（仅主代理）

同资产按「分格 → 掩码 → 属性」依次用新目录、预览 PNG 与归档路径（成功更新 `preparedDir`）；末尾为 `repartitionAndPack`/`editRegions` 直接取其 `package`，仅改分格切换或属性后调 `image.pack(preparedDir, archivePath)`，只提交最终归档。

- **分格切换与重划**：
  - 先试 `splitBubble(preparedDir, { pageId, regionId })` / `mergeBubble`（返回 `status: 'prepared'` 即生效）。
  - 返回 `repartition_required` 或格界有误时，用同次 `scanDir` 调 `inspectGroup(scanDir, { pageId, group }, previewPath)`，按阅读顺序构造 `parts`（`{ textBoxIds, translate?: true, message? }`；每格非空、每个 `textBoxId` 恰出现一次、注音随正文分配，新/重组子格填非空 `message`），调 `repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`（缺 `scanDir` 见 [维护与迁移指南](references/migration.md)）。
- **消字、掩码与补录**（无需 `scanDir`）：需画多边形或补录时调 `inspectPage(preparedDirOrSource, { pageId, regionIds? }, previewPath)`，结合绿线（排版）、洋红线（消字）与 `regions[].boxNorm` 填 `0~1000` 归一化顶点（`>= 3` 点），同资产汇总调 `editRegions(preparedDir, edits, outDir, archivePath)`：

|操作|`edits` 元素|
|---|---|
|补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点失真试 `'contour'`（整泡展开至子格）|
|调掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区，`mode` 优先 `'add'`（另 `'remove'`/`'replace'`），可附 `erase`，`target` 默认 `'both'`（仅补擦 `'erase'`，仅调排版 `'layout'` 且禁传 `erase`）|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'`/`'unframed'`，`direction` 取 `'vertical-rl'`/`'horizontal-tb'`，`message` 非空，可选 `erase`/`textColor`/`angle`，新号见 `created`|

- **版式属性**（均传 `(preparedDir, updates)`，返回 `{ directory, updated }`）：
  - `setFontSizes`：`[{ pageId, regionId, fontSize }]`（整数 `>= 4`，`null` 恢复自动；先精简或调断行，可在定点复核传 `fontSizes` 试排）。
  - `setAngles`：`[{ pageId, regionId, angle }]`（顺时针 `(-180, 180]`，`0`/`null` 归正，仅明显误倾时调整）。
  - `setTextColors`：`[{ pageId, regionId, textColor }]`（`[r, g, b]`，仅误取描边、融色或反白失真时调整）。

## 4. 整册交付与定点复核

常规 QA 上限 **1 轮整册 + 最多 1 次定点复核，严禁第 3 轮看图**：

1. 完成首轮合批提交后调 `generateFiles()`，全资产执行 `render({ mode: 'deliver' })`（得 `deliverTargets`），再调 `image.diffQaReports('work/image/qa-plan.json', deliverTargets, repairedPages)` 合并客观触发源（`repaired` ∪ `failure` ∪ `new_small_font` ∪ `extreme_small_font`）：
   - `totalPages === 0`：直接核对最终 `report.json` 并交付。
   - `totalPages > 0`：仅对 `diff.pagesByAsset` 调 `render({ mode: 'qa', pageIds })` + `image.planQa` 做 1 次定点复核。
2. 定点复核无碍时直接复用 `deliverTargets`；需收口修正的完成合批提交（难修项按前文设 `EXCLUDED` 止损），重取 `generateFiles()` 后**仅重渲受影响资产的整册 `deliver`**。
3. 交付前确认成果来自最新快照的整册 `deliver`（非选页预览）、单双语与来源页一一对应，并核对最终 `report.json` 统计与各 `reason`（失败回退勿报成功）；中断按 `project-operation` 补齐，失败残留不作终稿。

# 交付说明

按 `project-operation` 合并各资产最新 `output_path` 与 `bilingual_output_path` 下的 `<资产主名>/<相对页路径>` 子目录交付（勿再套资产名，中间产物留工作区），汇报：

- **交付概览**：单双语目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败、低字号与极低字号数）。
- **异常与放行**：按页列出未译、消字/排版失败、`EXTREME_SMALL` 与止损留原图的 `regionId` 及原因，简述放行瑕疵。
- **处理覆盖**：阅读方向/双页、导入识图与一致性覆盖、视觉 QA 覆盖（直查或子代理分片、`unresolved` 处置与定点复核页数；未看图说明原因与影响）。
- **精修提示**：无框艺术字与背景装饰字默认保留原图；手调掩码、样式或补录耗时且收益不定，需要时请指定页面或问题。
