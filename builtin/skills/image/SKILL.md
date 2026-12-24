---
name: image
description: 翻译、审校、分析或修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产的端到端处理方法。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入；自定义覆盖须保留同包全部 `.mjs` 与 `.py` 文件。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

阶段例外：

- **导入时看图兼翻译**：导入准备阶段看整页标注图同步定取舍、原文与译文，封包入库后直接回填工程译文（用户明确仅导入不翻译或只要原文时除外），无需再对新入库条目执行纯文本批译。
- **收尾与视觉验证**：新图完成译文回填后，仅要求翻译的按 `translation` 汇报结束；要求生成或交付译图的按 `project-operation` 进入「写回与验证」执行全册轻量化 QA。已有 `.image` 资产的翻译或审校按 `translation` 正常执行。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序：

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批整体封为一个 `.image` 资产（单图亦封包），不扫描游戏其余图片|
|当前格式 `.image`|直接翻校或写回；需编辑且缺准备目录时按[维护与迁移指南](references/migration.md)展开|
|非空补丁缺 `patch.mask` 或含旧字段 `backgroundColor` 的旧包|按同一指南在工作区无损转换，核对后替换资产|

- **格式与透明底**：支持静态 PNG/JPEG/WebP/BMP/AVIF 与单帧 GIF（不支持动图）；保原格式与透明通道（GIF 二值透明），未改页原字节直通；标注图、QA 与定位图以棋盘格显透明底。
- **阅读方向与双页**（仅凭已有资料判断，不为此看图）：
  - 明确分镜顺序时记录 `readingDirection`（`'rtl'` 右向左、`'ltr'` 左向右；与横竖排无关，不凭语言猜测），独立图、UI、未明或混向时省略。
  - 仅已定 `readingDirection` 且文件名明确标为合页（如 `012-013.jpg`）时记入跨页 `relativePath` 列表，宽图本身不算跨页。

# 导入准备

## 环境与设备

首次扫描、消字、成图或定位前，在独立 `workspace_run` 检查缺口（仅成图或定位时省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';
console.log({ missingPip: uv.missing(image.PIP_DEPENDENCIES), missingModels: image.missing_models() });
```

- **补齐依赖**：有缺口先告知用户下载或更新共享依赖与模型（全套约 108 MB，跨工程复用），再在独立调用中只补缺项（`await uv.run(['add', ...missingPip])`、`await image.prepare_models()`）。安装从**下一次** `workspace_run` 生效，失败报原始错误。
- **设备与租约**：默认省略设备（自动选独显或 macOS GPU，其余走 CPU）；脚本内管理不可重入 `gpu` 租约，外层勿重复申请或排队重启；WebGPU 故障自动降级 CPU，沿用结果并按 `runtime.fallback` 说明。仅指定或排障时强制 CPU：`scan(sources, scanDir, 'cpu')`，其余推理接口传 `{ device: 'cpu' }`。

## 1. 几何扫描与分片计划

按作品或交付范围分批，每批构造单段资产主名 `name`（不含 `/`）与自然页序 `sources`（`{ path, relativePath }`，POSIX 路径、保留扩展名）。多批同轮扫完并写入 `work/image/import-plan.json` 与 `work/image/recognize-plan.json` 复用；**禁止重扫**（会改变 `pageId`）。

```js
import { writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const naturalSort = (a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true });
const batches = [{ name: 'book', sources: [...sources].sort(naturalSort), readingDirection: undefined, spreads: [] }];
const scans = [];
for (const b of batches) {
  scans.push({ name: b.name, readingDirection: b.readingDirection, spreads: b.spreads, scan: await image.scan(b.sources, `work/image/${b.name}/scan`) });
}
const recognizePlan = image.planRecognize(scans);
await writeFile('work/image/import-plan.json', JSON.stringify({ scans }, null, 2));
await writeFile('work/image/recognize-plan.json', JSON.stringify(recognizePlan, null, 2));
console.log({
  batches: scans.map(({ name, scan }) => ({ name, pages: scan.pages.length, annotated: scan.annotatedPages, runtime: scan.runtime })),
  plan: { mode: recognizePlan.mode, pages: recognizePlan.totalPages, skipped: recognizePlan.skippedEmptyPages, shards: recognizePlan.shards.length },
});
```

- `recognizePlan.totalPages === 0`（全册零候选页）时跳过识图，直接以空选区 `[]` 封包。

## 2. 整页识图与翻译

默认 `translate = true`（识别时同步成译，加载 `writing-guide` 与 `writing-guide/references/translation.md`）；用户明确要求「仅导入不翻译」或只要原文时取 `translate = false`。

### 分流与派发

- **`recognizePlan.mode === 'direct'`（`<= 20` 页）**：主代理直做后进入「消字、封包与译文回填」。
- **`recognizePlan.mode === 'subagents'`（`> 20` 页）**：将 `recognizePlan.shards`（每片 `<= 30` 页，优先保留文件分组边界）按每批 `<= 4` 片调用 `subagent({ prompts })` 并行派发，收齐回执后进入「收拢与一致性扫查」。

每条 `prompt` 按以下 4 行样板填参（`translate === false` 时去掉 `writing-guide` 技能与目标语言，并注明「仅转写原文不翻译」），**勿复述技能规则**：

```text
先并行调 read_skill("image")、read_skill("writing-guide") 与 read_skill("writing-guide", "references/translation.md")，按「整页识图与翻译」处理分片 <shardId>（每批最多 3 页，每页仅看图 1 次，严禁重看与联网查原文）。
输入：work/image/recognize-plan.json；目标语言：<语言>；称谓与背景要点：<要点>。
产物：逐批记录并最终写至 ${ws.workDirectory}/recognize-result.json；仅输出应译区，漏检正文记 missed，称谓约定记 notes。
仅回报完成状态、产物路径与精简统计。
```

### 看图次数硬门闩与裁决流程

**硬门闩**（直查与子代理均须遵守）：

- **每页仅看图 1 次**：严格按 `shard.batches`（每批 `<= 3` 页、每页 1 张标注图）顺序推进，**总看图调用次数严格 `<= shard.batches.length` 次**。
- **严禁重看与场外查字**：严禁重发已看过的标注图，严禁翻查 `originals/` 或自行裁剪/缩放，严禁联网搜索或抓取网页核对原文。
- **当场止损、逐批落盘**：难辨小字或手写字看 1 眼结合上下文给最合理读法放行（无关小字直接略过，疑难漏检正文记 `missed` 留待 QA），绝不原地反复推敲；每批看完当轮即落盘并推进下一批，不跨批回头重看。

直查与子代理共用三步：

1. **读分片并看首批**：单次脚本内读分片与项目资料，直接输出第 1 批图文（无需另起探路脚本）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const shard = image.readRecognizeShard('work/image/recognize-plan.json', shardId); // direct 传 null
console.log({ shardId: shard.shardId, pages: shard.pageCount, batches: shard.batches.length });
console.log({ meta: await ws.readDataset('project_meta'), glossary: (await ws.readDataset('glossary')).length });
console.log(await readFile('project-knowledge.md', 'utf8').catch(() => ''));
console.log(shard.batches[0].compactText);
await Promise.all(shard.batches[0].imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批落盘并推进**：每批看完在同一次脚本中把本批裁决追加至暂存文件（子代理放 `${ws.workDirectory}/parts.json`，直查放 `work/image/parts.json`），同时调用 `image.readRecognizeShard` 取下一批 `batches[i]` 打印 `compactText` 并并发 `emitImage(imageFiles)`：
   - **标注口径**：蓝框气泡、橙框无框，页内短号贴外缘；`compactText` 带 `dense` 的为长信等高密块。
   - **取舍与转写**：按 `# 原稿与条目` **仅输出应译区**，噪声、出版杂项、装饰拟声与不译区直接省略（剪枝不消字不入包）。按阅读顺序忠实转写原文（保文字体系、浊点/小假名与标点；常规振假名不输出，表义/外来词/双关写 `主体(读音)`；普通区自然连句，`dense` 高密块保留段落换行）。
   - **语境翻译**：按 `writing-guide` 与术语表，结合整页分镜、动作与前后气泡定人称、语气与双关；无框吐槽与有效招牌同步成译。
3. **汇总落盘**：最后一批完成后合拢结果（跨页称谓小调整纯文本一次拧齐），子代理写 `${ws.workDirectory}/recognize-result.json`，直查写 `work/image/recognize-result.json`。

|产物字段|格式与说明|
|---|---|
|`shardId` / `reviewedPages`|分片编号与已看页面 `path` 数组（须覆盖本分片全部页面）|
|`pages`|`{ "<完整 pageId>": { "<短号>": { "src": "原文", "dst": "译文" } } }`；仅写应译区（`translate === false` 可省 `dst`），无应译区可省该页|
|`missed` / `notes`|漏检应译正文记 `[{ pageId, path, text, dst?, note }]`（留作 QA 线索）；本分片人名/称谓约定字符串数组记入 `notes`|

### 收拢与一致性扫查

`direct` 传单文件路径、`subagents` 仅收 `status === 'completed'` 项的 `${work_dir}/recognize-result.json`，调 `image.mergeRecognize('work/image/recognize-plan.json', resultFiles, { translate })`：

- **局部补齐**：异常结束项（`failed`/`turn_limit`/`stopped`）、`missingPages`、`conflicts` 或 `issues` 非空时，仅重派失败分片或局部仲裁争议项，不重做已完成分片；通道拒图或用户停止时停止识图并如实报告。
- **免二次看图与术语拧齐**：全员 `completed` 且 `merged.complete === true` 时免二次看图；`subagents` 且 `translate === true` 时，主代理对合并译文与 `merged.notes` 做一次**纯文本跨分片人名/称谓一致性扫查**，拧齐分裂译名后再入库。
- **传递线索**：`merged.missed` 或 `merged.notes` 非空时写入 `work/image/qa-notes.json`，供后续 QA 补录与核对。

## 3. 消字、封包与译文回填

1. **消字与封包**：读 `import-plan.json` 与 `merged.batches[i].selected`（全册零候选页传 `[]`），依次调 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`（`options` 可选 `{ readingDirection, spreadPageIds, device }`；有跨页 `spreads` 时按 `scan.pages` 将 `relativePath` 映射为 `spreadPageIds`，未命中报错），返回 `{ directory, package, pages, items, runtime? }`（`directory` 即 `preparedDir`）。
2. **提交资产**：核对 `packed.pages` 与来源页数一致后，按 `project-operation` 识别并单独提交 `files.creates`（更新旧资产走 `files.replaces`）。
3. **回填工程条目**：资产提交生效后重读 `await ws.readDataset('items')`，调 `image.buildImportUpdates(packedBatches, merged, items, { translate })`（`packedBatches` 每项含 `{ name, asset_path, directory }`），核对 `stats.unmatched` 与 `stats.mismatched` 均为 `0` 后提交 `updates`：
   - `translate === true`：选中条目统一设为 `PROCESSED`；保留已继承的非空译文，其余写入本轮 `dst`。
   - `translate === false`：仅将选中入包的 `unframed` 条目从 `EXCLUDED` 翻正为 `NONE`，留待后续 `translation` 流程。
4. 保留 `scan.directory` 与最新 `preparedDir` 至交付完成。

# 原稿与条目

工程仅导入当前版式，备用整泡或子格留包内无需手动互斥；`row_number` 为包内 `items.json` 从 `0` 开始的记录位置（可能不连续）。

- **内容取舍**（以信息价值为准，不以字数决定；阶段一剪枝与 QA 统一适用）：
  - **应译**：对白、独白、心声、框内或独立白底音效、分镜旁白、时间地点、手写吐槽、搞笑警示、章节标题、人物简介与剧情梗概。
  - **视画面判断**：有助剧情、笑点或理解场景的招牌、屏幕、纸条、海报；封面、UI 与透明底主体文字按用户范围处理。
  - **剪枝 / 排除**：出版杂项（栏眉作品名、页边人物条、编者导语、广告、社媒引导、下期预告、版权声明）与装饰噪声（无框手绘拟声拟态、氛围艺术字、背景杂字、页码、水印、扫描标记、孤立残片、乱码及整页视野下小到难以辨认的背景小字）。
- **文本与排版**：默认自动折行，仅标题/宣传框需固定分行时用 `\n`（竖排单 `\n` 换列对齐上缘、`\n\n` 留空列拆组）；保留有效空格，不用空格代标点或换行；`PROCESSED` 且空白译文仅消字；句中自然用标点，原文句末无句逗号不补；竖排连续问叹号正常输入。

# 写回与验证

## 生成成图与报告

先提交全部工程变更，再同轮获取写回快照、成图并保存 `work/image/qa-plan.json`（每次使用尚不存在的新输出目录）：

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
console.log({ targets: targets.map(({ asset_path, report }) => ({ asset_path, ...report })), qaPlan: { mode: qaPlan.mode, totalPages: qaPlan.totalPages, shards: qaPlan.shards.length } });
```

|目的|`render` 选项|返回目录|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 与临时字号|`output_path`、`bilingual_output_path`|

- **路径契约**：`qa_path`、`output_path`、`bilingual_output_path` **均为目录**（非单文件）。
  - `output_path` 与 `bilingual_output_path` 内部已含 `<资产主名>/<相对页路径>`，复制交付时直接合并其子目录，**勿再套资产名**。
  - 看图路径一律取 `image.planQa(targets)` 产出的绝对 `qaFile`（定点复核同样经 `planQa` 取路径），勿直接传 `qa_path` 给 `ws.emitImage`。
- **报告口径**：先读 `report.path` 指向的 `report.json`；`summary.originals` 含主动保留与失败回退（勿全算漏译），`smallFontCount` 统计 `fontSize <= 12` 的已译区域。

## 全册轻量化 QA

### 1. 分流与派发

- **`qaPlan.mode === 'direct'`（`<= 20` 页）**：主代理直查后进入「合批提交」。
- **`qaPlan.mode === 'subagents'`（`> 20` 页）**：确认 `work/image/qa-notes.json` 已汇总阶段一 `missed`/`notes`（无则省略），将 `qaPlan.shards`（每片 `<= 30` 页，优先保留文件分组边界）按每批 `<= 4` 片调用 `subagent({ prompts })` 并行派发，收齐回执后进入「子代理收拢与免复验」。

每条 `prompt` 按以下 4 行样板填参，**勿复述技能规则，勿禁用 `packageRepairs`**，无需传 `import-plan.json` 或 `preparedDir`：

```text
先调 read_skill("image")，按「全册轻量化 QA」对分片 <shardId> 做快速视觉验收（每批最多 10 页，每页仅看图 1 次，只抓成图与漏检硬伤，不对正常译文润色）。
输入：work/image/qa-plan.json、work/image/qa-notes.json（存在时）；目标语言：<语言>；称谓要点：<要点>。
产物：写至 ${ws.workDirectory}/qa-result.json；可声明轻量 packageRepairs，需画多边形/补录/重划格界记 unresolved。
仅回报完成状态、产物路径与精简统计。
```

### 2. 快速核验流程

聚焦成图质量与完整性硬伤，**不对正常译文逐句润色**。直查与子代理共用三步：

1. **绑定分片并看首批**：单次脚本内调 `image.readQaShard('work/image/qa-plan.json', shardId, await ws.readDataset('items'))`（`direct` 传 `null`），同次读 `qa-notes.json`（存在时）、`glossary` 与 `project-knowledge.md`，打印首批 `compactText` 并并发 `emitImage(imageFiles)`；勿手写 `row` 关联，勿截断 `pageId`。
2. **逐批看图裁决**：按 `shard.batches`（每批 `<= 10` 页、`<= 14 KiB`）顺序推进（左原图、右译图仅框 `output === 'original'`；`imageFiles` 为空表示续传上一批末页文字，读完再裁决，勿重发图）：
   - **硬门闩**：每页**仅看图 1 次**，总看图次数严格 **`<= shard.batches.length` 次**；严禁重发已看过的对照图，严禁翻查 `originals/`、`annotated/`、`layout-areas/`、`patches/`、`image.json` 或 `scan.json`，严禁裁剪、拼图、缩放或联网查原文；子代理不调 `inspectPage`/`inspectGroup`；边缘难辨小字当场放行或记 `unresolved`。
3. **落盘**：子代理写 `${ws.workDirectory}/qa-result.json`，直查写 `work/image/qa-progress.json`。

|产物字段|格式与说明|
|---|---|
|`shardId` / `reviewedPages`|分片编号与已查页面 `path` 数组（须覆盖本分片全部页面）|
|`itemUpdates`|`[{ item_id, dst?, status?, reason }]`；`item_id` 为正整数且至少含 `dst` 或 `status`|
|`packageRepairs`|仅填无需定位图的轻量改包：`[{ asset_path, action, params, postTranslations? }]`；`splitBubble`/`mergeBubble` 的 `params` 为单对象 `{ pageId, regionId }`，`editRegions`（仅纯补消字 `[{ pageId, regionId, erase }]`）/`setFontSizes`/`setAngles`/`setTextColors` 的 `params` 为对象数组（均须含完整 `pageId`），`postTranslations` 为 `[{ message, dst, status? }]`|
|`acceptedMinor` / `unresolved`|放行摘要字符串数组；需仲裁或定位（画多边形、补录、重划格界）记 `[{ asset_path, pageId, path, regionId, issue }]`（须填完整 `pageId`）|

|画面标记与报告|快速判定与处理|
|---|---|
|青细框，无 `reason`|仅在已有 `.image` 或误排时按 `# 原稿与条目` 核实；新图已剪枝，不借邻近框补字|
|黄粗框 `translation_incomplete`|补译文；属排除范围设 `EXCLUDED`|
|红粗框 `erase_failed` / `layout_no_fit`|前者先补消字，需扩掩码时直查走「修复资产」、子代理记 `unresolved`；后者先精简译文或调断行，仍不足再分格或固定字号|
|无标记，`output === 'translated'`|误译杂项设 `EXCLUDED`；合并相邻无框时被吸收邻区设 `PROCESSED` 且 `dst: ''`（仅消字，勿换包）；明显残笔、挤压、融色、跨框或多泡合排对应修正|
|无译文、无标记且无条目|对照 `qa-notes.json` 的 `missed` 核实漏检正文/线索气泡；确认应译时直查走「修复资产」补录，子代理记 `unresolved`|

- **必须修复**：漏检或漏译正文/线索、误译杂项、黄红框、严重多泡合排、影响辨读的挤压/融色/遮挡、大面积消字残笔、明显误擦、网点或透明边缘破损。
- **直接放行**：不影响语义与辨读的孤立单字/拟声小泡漏检、轻微碰边、角度与深浅偏差、细小网点瑕疵及主观字号偏好，不为此定位、补录、试排或改包。

### 3. 子代理收拢与免复验

仅 `subagents` 执行。仅收集 `status === 'completed'` 项的 `${work_dir}/qa-result.json` 调 `image.mergeQa('work/image/qa-plan.json', resultFiles)`：

- **`merged.complete` 语义**：`missingPages`、`itemConflicts`、`unresolved`、`issues` 全空时为 `true`（自动拦截非法或截断 `pageId`，并将批量 `packageRepairs.params` 归一化为数组）。
- **免二次看图**：全员 `completed` 且 `merged.complete === true` 时免二次看首轮对照图；纯文本核对跨分片无冲突后直接进入「合批提交」。

|异常情况|局部介入方式|
|---|---|
|异常结束项（`failed`/`turn_limit`/`stopped`）或 `missingPages` 非空|仅重派失败分片；局部缺页复用 `planQa` 分流补查，不重做已完成分片|
|`itemConflicts`/`issues`/`unresolved` 非空，或跨分片称谓冲突|仅处理争议项；需定位的页面按「修复资产」处理；确需看图仲裁时仍只看整页对照图|
|改包报错 / 通道不支持图像 / 用户停止|报错仅重做报错页；拒图或用户停止则停止看图 QA 并如实报告|

## 合批提交

按序执行（跳过无变更步），每次写入后重读最新快照：

1. **提交条目**：合批绑定 `fp` 提交 `items.updates`；绑定时做一次纯文本异常自检，排查 `dst` 相对 `src` 长度/语义异常跳变及误留出版栏眉。
2. **替换资产**：同资产全部改包完成后按 `project-operation` 单独提交 `files.replaces`（`inheritance_mode: 'inherit'`，不与条目混批），记录本轮改包页 `repairedPages = [{ asset_path, pageId }]`。
3. **核对继承并补译**：核对回执 `preserved`/`inherited`/`contested`，按方案（含 `postTranslations`）补译待译条目再提交 `items.updates`。

## 修复资产

仅主代理执行。同资产按「分格 → 掩码 → 属性」依次修改，每次用新输出目录、预览 PNG 与归档路径（成功更新 `preparedDir`，失败保留上次目录）；末尾为 `repartitionAndPack`/`editRegions` 直接取其 `package`，仅改版式或属性后调 `image.pack(preparedDir, archivePath)`，只提交最终归档并回「合批提交」。

- **切换或重划格界**：
  - 先试 `splitBubble(preparedDir, { pageId, regionId })` / `mergeBubble`（整泡或子格编号均可；返回 `prepared` 即生效）。
  - 返回 `repartition_required` 或格界错时，用同次 `scanDir` 调 `inspectGroup(scanDir, { pageId, group }, previewPath)`（不占 GPU 租约），按阅读顺序构造 `parts`（`{ textBoxIds, translate?: true, message? }`，每格至少一框、每 `textBoxId` 恰现一次、注音随正文分配，新/重组子格填非空 `message`）并调 `repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`；缺同次 `scanDir` 禁止重扫改旧包，见[维护与迁移指南](references/migration.md)。
- **消字、掩码与补录**（无需 `scanDir`）：仅确需画多边形或补录时调 `inspectPage(preparedDirOrSource, { pageId, regionIds? }, previewPath)`（**仅画多边形，不用于读字**；兼容 `preparedDir` 与 `sources/<asset>`，不占 GPU 租约），结合绿线（排版）、洋红线（消字）与 `regions[].boxNorm` 填 `0~1000` 归一化多边形顶点（至少 3 点），汇总同资产编辑一次调 `editRegions(preparedDir, edits, outDir, archivePath)`：

|操作|`edits` 元素|
|---|---|
|补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点失真试 `'contour'`（整泡展开至子格）|
|调掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区，`mode` 优先 `'add'`（另 `'remove'`/`'replace'`），可附 `erase`，`target` 默认 `'both'`（仅补擦 `'erase'`，仅调排版 `'layout'` 且不传 `erase`）|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'`/`'unframed'`，`direction` 取 `'vertical-rl'`/`'horizontal-tb'`，`message` 非空，按需附 `erase`/`textColor`/`angle`，新编号见 `created`|

- **版式属性**（传 `preparedDir` 与含 `pageId`/`regionId` 的更新数组）：
  - **字号**：先调断行或精简译文，可先在定点复核传 `fontSizes`（整数 `>= 4`，`null` 恢复自动）试排，再调 `setFontSizes` 固化。
  - **倾角 / 字色**：仅明显误倾时调 `setAngles`（顺时针 `(-180, 180]`，`0`/`null` 归正）；仅误取描边、融色或双态失真时调 `setTextColors`（`[r, g, b]`）。

## 验收与看图上限

常规自动 QA 上限 **1 轮整册 + 最多 1 次定点复核，严禁第 3 轮看图循环**；用户指定精修仅做指定页选页 QA。按直线 3 步收尾：

1. **整册终稿**：提交全部首轮条目与改包后，重取写回快照并整册执行 `render({ mode: 'deliver' })`（得 `deliverTargets`）。
2. **报告客观筛异常**：调 `image.diffQaReports('work/image/qa-plan.json', deliverTargets, repairedPages)`，合并三类触发页：`repaired` ∪ `failure` ∪ `new_small_font`：
   - `totalPages === 0`：直接核对最终报告并交付，零额外渲染与看图。
   - `totalPages > 0`：仅对 `diff.pagesByAsset` 命中页调 `render({ mode: 'qa', pageIds })`，用 `image.planQa(spotTargets)` 取 `qaFile` 定点看图 1 次。
3. **止损与局部重渲**：确认无碍直接复用现成 `deliver` 成果；确需修正的个别区域先「合批提交」（难修则设 `EXCLUDED` 留原图并记因），再重取写回快照、**仅重渲受影响资产的整册 `deliver`**，其余资产直接复用。

交付前核对：成果来自最新快照的整册 `deliver`（非选页预览），单双语与来源页一一对应；核对最终 `report.json` 页数、`summary` 及各 `reason`（失败回退勿报成功）；中断按 `project-operation` 补齐，无法补齐说明未交付范围且失败残留不作终稿。

# 交付说明

按 `project-operation` 汇总各资产最新 `output_path` 与 `bilingual_output_path` 并直接合并其 `<资产主名>/<相对页路径>` 子目录交付；报告、标注图与 QA 产物留工作区，汇报四项：

- **交付概览**：两交付目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败数、低字号数）。
- **异常与放行**：按页列出未译、消字失败、排版失败与止损留原图的 `regionId` 及原因，简述放行瑕疵。
- **处理覆盖**：阅读方向/双页、阶段一识图翻译覆盖（总页数、直做或子代理分片、跳过空白页、术语一致性扫查）、阶段二 QA 覆盖（直查或子代理分片、补录/修复与 `diffQaReports` 触发的定点复核页数）；未看图说明原因与影响。
- **精修提示**：提醒用户手调掩码、字色、角度、字号或补录小字耗时较长且收益不确定，如需精修请指定页面或问题。
