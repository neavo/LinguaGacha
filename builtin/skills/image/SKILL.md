---
name: image
description: 翻译、审校、分析或修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产的端到端处理方法。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入；自定义覆盖须保留同包全部 `.mjs` 与 `.py` 文件。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

阶段例外：

- **导入时一步识图兼翻译**：新图在导入准备阶段按单页「参考大图 + 高清切片图集」经 `batch_llm_request` 一步完成剪枝、识字与翻译，入库后直接回填译文，跳过纯文本批译。
- **复合指令单一主干**：用户对新图同时要求术语（`glossary`）、翻译（`translation`）、审校（`review`）与导出（`project-operation`）时，按「一步识图兼翻译 → 跨页一致性拧齐并同步沉淀术语表（跳过倒挂多轮纯文本术语采样）→ 收敛客观 `warnings`（跳过重复纯文本通读）→ 写回与轻量化视觉 QA」推进。
- **收尾分流**：新图回填译文后，仅要求翻译的按 `translation` 汇报结束；要求生成或交付译图的按 `project-operation` 进入「写回与验证」。已有 `.image` 资产的翻校按 `translation` 正常执行。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序：

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批整体封为一个 `.image` 资产（单图亦封包），不扫描游戏其余图片|
|当前格式 `.image`|直接翻校或写回；需编辑且缺准备目录时按[维护与迁移指南](references/migration.md)展开|
|非空补丁缺 `patch.mask` 或含旧字段 `backgroundColor` 的旧包|按同一指南在工作区无损转换，核对后替换资产|

- **格式与透明底**：支持静态 PNG/JPEG/WebP/BMP/AVIF 与单帧 GIF（不支持动图）；保原格式与透明通道，未改页原字节直通；参考图、QA 与定位图以棋盘格显透明底。
- **阅读方向与双页**（仅凭来源、目录名、文件名与尺寸判断，不为此看图）：
  - 明确分镜顺序时记录 `readingDirection`（`'rtl'` 右向左、`'ltr'` 左向右；明显日漫单行本默认 `'rtl'`，美/法/韩漫按实际分镜或条漫取 `'ltr'`）；独立图、UI 或混向时省略。
  - 已定 `readingDirection` 且文件名标明合页（如 `012-013.jpg`），或目录/命名标明双页且宽幅明显（`W/H >= 1.5`）时，将对应 `relativePath` 记入 `spreads`。

# 导入准备

## 环境与设备

首次扫描、消字、成图或定位前，在独立 `workspace_run` 检查缺口（仅成图或定位时省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';
console.log({ missingPip: uv.missing(image.PIP_DEPENDENCIES), missingModels: image.missing_models() });
```

- **补齐依赖**：有缺口先告知用户待更新的共享依赖与模型（全套约 108 MB，跨工程复用），再在独立调用中只补缺项（`await uv.run(['add', ...missingPip])`、`await image.prepare_models()`）。安装从**下一次** `workspace_run` 生效，失败报原始错误。
- **设备与租约**：默认省略设备（自动选独显或 macOS GPU，其余走 CPU）；脚本内管理不可重入 `gpu` 租约，外层勿重复申请；WebGPU 故障自动降级 CPU，沿用结果并按 `runtime.fallback` 说明。仅指定或排障时强制 CPU：`scan(sources, scanDir, 'cpu')`，其余推理接口传 `{ device: 'cpu' }`。

## 1. 几何扫描与请求打包

按作品或交付范围分批，每批构造单段资产主名 `name`（不含 `/`）与自然页序 `sources`（`{ path, relativePath }`，POSIX 路径、保留扩展名）。同轮扫完并打包请求清单，写入 `work/image/import-plan.json` 复用；**禁止重扫**（会改变 `pageId`）。

加载 `writing-guide` 与 `writing-guide/references/translation.md`；有既有术语表或称谓要点时，精简写入 `context` 供共享前缀复用。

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
const session = image.prepareRecognize(scans, 'work/image/recognize', {
  targetLanguage: meta.target_language,
  context: '', // 有既有术语或称谓要点时精简写入
});
await writeFile('work/image/import-plan.json', JSON.stringify({ scans }, null, 2));
console.log({
  batches: scans.map(({ name, scan }) => ({ name, pages: scan.pages.length, annotated: scan.annotatedPages, sheets: scan.sheetCount, runtime: scan.runtime })),
  recognize: { totalPages: session.totalPages, skipped: session.skippedEmptyPages, probeFile: session.probeFile, requestFile: session.requestFile },
});
```

- `session.totalPages === 0`（全册零候选页）时跳过识图，直接以空选区 `[]` 封包。

## 2. 单页并发识图兼翻译

统一调用 `batch_llm_request({ model_usage: 'agent', thinking_downgrade: true, request_file })`：

1. **探针预检**（`session.probeFile !== null` 时）：先跑 `session.probeFile`，调 `await image.collectRecognize('work/image/recognize', probeResultFile)`；若 `noImage === true`（纯文本模型或通道拒图）或用户停止，立即中止并如实报告。
2. **余量并发**：跑完 `session.requestFile`（无探针时直接跑此文件）。
3. **收拢与续跑**：汇总全部 `result_file` 调 `await image.collectRecognize('work/image/recognize', resultFiles)`：
   - `complete === true`：进入下一步。
   - `noImage === true` 或用户停止：中止并如实报告。
   - `retryFile !== null`：用 `retryFile` 仅重跑失败页并追加重收（常规最多续跑 2 次）；仍失败的个别页按 `failedPages[].refFile` 与 `sheetFiles` 局部看图补齐或记因，不重跑已成功页。

## 3. 一致性拧齐、消字封包与回填

1. **跨页一致性扫查**（多页时）：纯文本扫查 `collected.batches` 全语种（不限片假名）人名、专名、称谓与标点（`……` vs `...`）分裂项，就地拧齐 `dst`；用户要求术语表时同步沉淀并提交 `glossary`。
2. **消字与封包**：按 `import-plan.json` 与 `collected.batches[i].selected`（零候选页传 `[]`）依次调 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`（`options` 可选 `{ readingDirection, spreadPageIds, device }`；有 `spreads` 时按 `scan.pages` 映射为 `spreadPageIds`，未命中报错），得 `{ directory, package, pages, items, runtime? }`（`directory` 即 `preparedDir`）。
3. **提交资产**：核对 `packed.pages` 与来源页数一致后，按 `project-operation` 单独提交 `files.creates`（更新旧资产走 `files.replaces`）。
4. **回填工程条目**：资产提交生效后重读 `await ws.readDataset('items')`，调 `image.buildImportUpdates(packedBatches, collected, items)`（`packedBatches` 每项含 `{ name, asset_path, directory }`），核对 `stats.unmatched` 与 `stats.mismatched` 均为 `0` 后提交 `items.updates`（选中条目设为 `PROCESSED`；保留已继承非空译文，其余写入本轮 `dst`）。
5. 保留 `scan.directory` 与最新 `preparedDir` 至交付完成。

# 原稿与条目

工程仅导入当前版式，备用整泡或子格留包内无需手动互斥；`row_number` 为包内 `items.json` 从 `0` 开始的记录位置（可能不连续）。

- **内容取舍**（以信息价值为准，阶段一与 QA 统一适用）：
  - **应译**：对白、独白、心声、框内或独立白底音效、分镜旁白、时间地点、手写吐槽、搞笑警示、章节标题、人物简介与剧情梗概。
  - **视画面判断**：有助剧情、笑点或理解场景的招牌、屏幕、纸条、海报、脚注；封面、UI 与透明底主体文字按用户范围处理。
  - **剪枝 / 排除**：出版杂项（栏眉作品名、页边人物条、编者导语、广告、社媒引导、下期预告、版权免责声明）与装饰噪声（无框手绘拟声拟态、氛围艺术字、背景杂字、页码、水印、扫描标记、孤立残片、画面误检）。
- **文本与排版**：默认自动折行，仅标题或宣传框需固定分行时用 `\n`（竖排单 `\n` 换列对齐上缘、`\n\n` 留空列拆组）；保留有效空格，不用空格代标点或换行；`PROCESSED` 且空白译文仅消字；省略号统一 `……`，原文句末无句逗号不补；竖排连续问叹号正常输入。

# 写回与验证

## 1. 首轮 QA 成图与计划

先提交全部工程变更（若复合指令含审校要求，此步先收敛客观 `warnings`），再同轮获取写回快照、渲染首轮 QA 图并保存 `work/image/qa-plan.json`（每次使用尚不存在的新输出目录）：

```js
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateFiles } from '@lg/project';
import * as image from '@lg-skill/image/scripts/image.mjs';

const { writeback } = await generateFiles();
const targets = [];
for (const asset of writeback?.files ?? []) {
  if (!/\.image$/iu.test(asset)) continue;
  const result = await image.render({
    asset_path: asset, source: path.resolve('sources', asset),
    input: path.resolve(writeback.input_path, asset, 'items.json'),
    output: path.resolve('work/image/qa', asset), mode: 'qa',
  });
  targets.push({ asset_path: asset, ...result });
}
const qaPlan = image.planQa(targets);
await writeFile('work/image/qa-plan.json', JSON.stringify(qaPlan, null, 2));
console.log({
  targets: targets.map(({ asset_path, report }) => ({ asset_path, ...report })),
  qaPlan: { mode: qaPlan.mode, pages: qaPlan.totalPages, images: qaPlan.totalImages, shards: qaPlan.shards.map((s) => ({ id: s.shardId, pages: s.pageCount, images: s.imageCount, regions: s.regionCount })) },
});
```

|目的|`render` 选项|返回目录|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 与临时字号|`output_path`、`bilingual_output_path`|

- **路径契约**：`qa_path`、`output_path`、`bilingual_output_path` **均为目录**；看图路径一律取 `readQaShard` 返回的 `imageFiles`（条漫已自动纵向切段），勿直接传 `qa_path` 给 `ws.emitImage`。
- **报告口径**：先读 `report.path` 指向的 `report.json`；`summary.originals` 含主动保留与失败回退（勿全算漏译）；`smallFontCount` 与 `extremeSmallFontCount` 分别统计低字号与极低字号异常数（对应文本中 `EXTREME_SMALL` 标记）。

## 2. 全册轻量化 QA

### 分流与派发

- **`qaPlan.mode === 'direct'`**：主代理直查（`shardId = 'direct'`，结果写入 `work/image/qa-progress.jsonl`），完成后进入「合批提交」。
- **`qaPlan.mode === 'subagents'`**：将全部 `qaPlan.shards` 一次性提交 `subagent({ prompts })`，收齐回执后进入「收拢与强制闭环」。

每条 `prompt` 按以下 4 行样板填参，**勿复述技能规则，勿禁用 `packageRepairs`**：

```text
先调 read_skill("image")，按「全册轻量化 QA」验收分片 <shardId>（聚焦成图硬伤与漏检，不对正常译文润色）。
输入：work/image/qa-plan.json；目标语言：<语言>；称谓要点：<要点>。
产物：逐批追加至 ${ws.workDirectory}/qa-result.jsonl；轻量改包写 packageRepairs，需画多边形/补录/重划格界记 unresolved。
仅回报完成状态、产物路径与精简统计。
```

### 逐批看图与增量落盘（直查与子代理共用）

直查时 `shardId = 'direct'`、`outFile = 'work/image/qa-progress.jsonl'`；子代理时 `outFile = `${ws.workDirectory}/qa-result.jsonl``。

1. **首批合并**（单次脚本读分片、工程资料并输出第 1 批图文）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const shard = image.readQaShard('work/image/qa-plan.json', shardId, await ws.readDataset('items'));
console.log({ shardId: shard.shardId, pages: shard.pageCount, images: shard.imageCount, batches: shard.batches.length, unbound: shard.unboundEntries });
console.log({ glossary: (await ws.readDataset('glossary')).length, knowledge: (await readFile('project-knowledge.md', 'utf8').catch(() => '')).slice(0, 800) });
console.log(shard.batches[0].compactText);
await Promise.all(shard.batches[0].imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批追加并推进**（每批看完同次脚本追加 1 行 JSONL 并输出下一批；末批追加完即结束，无需汇总脚本）：

```js
import { appendFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

await appendFile(outFile, JSON.stringify({ reviewedPages: ['book/01.jpg'] }) + '\n'); // 有问题时同对象附可选字段
const next = image.readQaShard('work/image/qa-plan.json', shardId, await ws.readDataset('items')).batches[nextIndex];
if (next) {
  console.log(next.compactText);
  await Promise.all(next.imageFiles.map((f) => ws.emitImage(f)));
}
```

看图硬门闩：

- 每页仅看图 1 次，总看图次数 `<= shard.batches.length`（`imageFiles` 为空表示续传上一批末页文字，勿重发图）。
- 严禁翻查 `originals/`、`annotated/`、`layout-areas/`、`patches/`、`image.json`、`scan.json` 或脚本源码，严禁裁剪、缩放或联网查原文。
- 子代理不调用 `inspectPage` / `inspectGroup`。

逐行 JSONL 结构（`reviewedPages` 必填；无记录的可选字段直接省略）：

```json
{"reviewedPages":["book/01.jpg"],"itemUpdates":[{"item_id":12,"dst":"修正译文","status":"PROCESSED","reason":"漏字"}],"packageRepairs":[{"asset_path":"book.image","action":"setTextColors","params":[{"pageId":"<完整UUID>","regionId":"r0002","textColor":[255,255,255]}]}],"acceptedMinor":["book/01.jpg r0003 轻微碰边"],"unresolved":[{"asset_path":"book.image","pageId":"<完整UUID>","path":"book/01.jpg","regionId":"r0005","issue":"消字残笔需扩掩码"}]}
```

|可选字段|适用范围与参数格式|
|---|---|
|`itemUpdates`|译文或状态修正：`[{ item_id, dst?, status?, reason? }]`|
|`packageRepairs`|仅无需定位图的轻量改包；`splitBubble`/`mergeBubble` 的 `params` 为单对象 `{ pageId, regionId }`；`editRegions`（仅纯补消字 `[{ pageId, regionId, erase }]`）/`setFontSizes`/`setAngles`/`setTextColors` 为对象数组（均须含完整 `pageId` 与真实 `regionId`）；可附 `postTranslations: [{ message, dst, status? }]`|
|`acceptedMinor`|放行瑕疵简述字符串数组|
|`unresolved`|需画多边形、补录或重划格界：`regionId` 须为该页真实编号（严禁逗号拼接），仅漏检新建时填空串 `""`|

### 判定与放行标准

必核左原图与右译图的气泡数量与位置一一对应，关注页眉、`ERR=` 与 `EXTREME_SMALL` 标记：

|画面观察|判定与处理|
|---|---|
|青细框（原图保留）|仅在已有 `.image` 或误排时核实；新图已剪枝，不借邻近框补字|
|黄粗框 `translation_incomplete` / `EXTREME_SMALL`|缺译文补译或设 `EXCLUDED`；`EXTREME_SMALL` 排查串框、译文过长或误框，对应精简、修包或 `EXCLUDED`|
|红粗框 `erase_failed` / `layout_no_fit`|前者补消字，需扩掩码时直查修包、子代理记 `unresolved`；后者先精简或调断行，仍不足再分格或固定字号|
|右图无标记译文区|核对左原图：误译杂项设 `EXCLUDED`；吸收邻区无框设 `PROCESSED` 且 `dst: ''`（仅消字）；命中硬伤对应修正|
|左图漏译正文且右图无标记|属应译正文或关键线索时，直查走「修复资产」补录，子代理记 `unresolved`（`regionId: ""`）|

- **必须修复（严禁记入 `acceptedMinor` 放行）**：漏检或漏译正文/线索、串页/串框、未擦原字、跨气泡框线、多泡合排、LOGO 擦毁叠字、彩底融色、`EXTREME_SMALL`、黄红框、明显消字残笔或误擦。
- **直接放行（可记入 `acceptedMinor`）**：不影响语义与辨读的孤立拟声漏检、轻微碰边、轻微角度或色差偏差、细小网点瑕疵及主观字号偏好。

### 收拢与强制闭环

收集 `status === 'completed'` 项的结果文件调 `image.mergeQa('work/image/qa-plan.json', resultFiles)`，返回 `{ complete, stats, missingPages, itemConflicts, issues, itemUpdates, repairsByAsset, acceptedMinor, unresolved }`：

- **`complete === true`**：免二次看首轮对照图，核对跨分片称谓无冲突后进入「合批提交」。
- **`complete === false`（严禁跳过破损项直接交付）**：
  - 异常结束项或 `missingPages` 非空：仅重派失败分片或补查缺页，不重做已完成分片。
  - `itemConflicts` / `issues` 非空：仅针对争议项修正或看对应整页对照图仲裁。
  - `unresolved` 非空：主代理逐条按「修复资产」闭环；确属难修且继续修改收益极低的区域，显式设为 `EXCLUDED` 还原干净原图并在交付说明列明，严禁保留擦损叠字直接交付。
  - 通道拒图或用户停止：停止看图 QA 并如实报告未覆盖范围。

## 3. 合批提交与资产修复

### 合批提交

按序执行（跳过无变更步），每次写入后重读最新快照：

1. **提交条目**：将 `merged.itemUpdates` 绑定最新 `fp` 合批提交 `items.updates`。
2. **替换资产**：同资产全部改包（`merged.repairsByAsset[asset]` 与解决 `unresolved` 的改包）完成后，按 `project-operation` 单独提交 `files.replaces`（`inheritance_mode: 'inherit'`，不与条目混批），记录改包页 `repairedPages = [{ asset_path, pageId }]`。
3. **核对继承并补译**：核对回执 `preserved`/`inherited`/`contested`，按方案（含 `postTranslations`）补译待译条目再提交 `items.updates`。

### 修复资产（仅主代理）

同资产按「分格 → 掩码 → 属性」依次修改，每次用新输出目录、预览 PNG 与归档路径（成功更新 `preparedDir`，失败保留上次目录）；末尾为 `repartitionAndPack`/`editRegions` 直接取其 `package`，仅改版式或属性后调 `image.pack(preparedDir, archivePath)`，只提交最终归档并回「合批提交」。

- **分格切换或重划**：
  - 先试 `splitBubble(preparedDir, { pageId, regionId })` / `mergeBubble`（返回 `{ status: 'prepared' }` 即生效）。
  - 返回 `repartition_required` 或格界错时，用同次 `scanDir` 调 `inspectGroup(scanDir, { pageId, group }, previewPath)`，按阅读顺序构造 `parts`（`{ textBoxIds, translate?: true, message? }`；每格至少一框、每 `textBoxId` 恰现一次、注音随正文分配，新/重组子格填非空 `message`），调 `repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`；缺同次 `scanDir` 见[维护与迁移指南](references/migration.md)。
- **消字、掩码与补录**（无需 `scanDir`）：
  - 仅确需画多边形或补录时调 `inspectPage(preparedDirOrSource, { pageId, regionIds? }, previewPath)`，结合绿线（排版）、洋红线（消字）与 `regions[].boxNorm` 填 `0~1000` 归一化多边形顶点（至少 3 点），汇总同资产编辑一次调 `editRegions(preparedDir, edits, outDir, archivePath)`：

|操作|`edits` 元素|
|---|---|
|补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点失真试 `'contour'`（整泡展开至子格）|
|调掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区，`mode` 优先 `'add'`（另 `'remove'`/`'replace'`），可附 `erase`，`target` 默认 `'both'`（仅补擦 `'erase'`，仅调排版 `'layout'` 且不传 `erase`）|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'`/`'unframed'`，`direction` 取 `'vertical-rl'`/`'horizontal-tb'`，`message` 非空，按需附 `erase`/`textColor`/`angle`，新编号见 `created`|

- **版式属性**（均传 `(preparedDir, updates)`，返回 `{ directory, updated }`）：
  - `setFontSizes`：`[{ pageId, regionId, fontSize }]`（整数 `>= 4`，`null` 恢复自动）；先调断行或精简译文，可先在定点复核传 `fontSizes` 试排再固化，接口自动拦截超出区域框尺寸的过大字号。
  - `setAngles`：`[{ pageId, regionId, angle }]`；仅明显误倾时调整（顺时针 `(-180, 180]`，`0`/`null` 归正）。
  - `setTextColors`：`[{ pageId, regionId, textColor }]`；仅误取描边、融色或反白失真时调整（`[r, g, b]`）。

## 4. 整册交付与定点复核

常规自动 QA 上限 **1 轮整册 + 最多 1 次定点复核，严禁第 3 轮看图循环**：

1. **整册渲染与客观筛选**：完成全部首轮「合批提交」后调 `generateFiles()`，基于最新快照对全部资产执行 `render({ mode: 'deliver' })`（得 `deliverTargets`），再调 `image.diffQaReports('work/image/qa-plan.json', deliverTargets, repairedPages)` 合并客观触发源（`repaired` ∪ `failure` ∪ `new_small_font` ∪ `extreme_small_font`）：
   - `totalPages === 0`：零额外看图与渲染，直接核对最终报告并交付。
   - `totalPages > 0`：仅对 `diff.pagesByAsset` 命中页调 `render({ mode: 'qa', pageIds })`，经 `image.planQa(spotTargets)` 取图做 1 次定点复核。
2. **止损与局部重渲**：定点复核确认无碍时，直接复用现成 `deliverTargets`；确需收口修正的个别区域先完成「合批提交」（难修则设 `EXCLUDED` 留干净原图并记因），重取 `generateFiles()` 后**仅重渲受影响资产的整册 `deliver`**，其余资产直接复用。

交付前核对：成果来自最新快照的整册 `deliver`（非选页预览），单双语与来源页一一对应；核对最终 `report.json` 页数、`summary` 与各 `reason`（失败回退勿报成功）；中断按 `project-operation` 补齐，无法补齐说明未交付范围且失败残留不作终稿。

# 交付说明

按 `project-operation` 汇总各资产最新 `output_path` 与 `bilingual_output_path` 并直接合并其 `<资产主名>/<相对页路径>` 子目录交付（勿再套资产名）；报告、参考图、切片与 QA 产物留工作区，汇报四项：

- **交付概览**：两交付目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败数、低字号与极低字号数）。
- **异常与放行**：按页列出未译、消字失败、排版失败、`EXTREME_SMALL` 与止损留原图的 `regionId` 及原因，简述放行瑕疵。
- **处理覆盖**：阅读方向/双页、阶段一并发识图覆盖（总页数、跳过空白页、续跑、跨页称谓拧齐与术语同步）、阶段二 QA 覆盖（直查或子代理分片、`unresolved` 处置、定点复核页数）；未看图说明原因与影响。
- **精修提示**：提醒用户手调掩码、字色、角度、字号或补录小字耗时较长且收益不确定，如需精修请指定页面或问题。
