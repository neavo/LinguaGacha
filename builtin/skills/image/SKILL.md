---
name: image
description: 翻译、审校、分析、修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产在各阶段的处理方法。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入（自定义覆盖须保留同包全部 `.mjs` 与 `.py` 文件）；已有资产维护、指定页面手工精修与旧包迁移按需读取 [维护、精修与迁移指南](references/migration.md)。

技能加载后提醒用户使用「GPT/Gemini」等视觉能力较强的模型以获得更佳效果。

阶段例外：

- **导入准备**：新图经 `batch_llm_request` 对全部有字区域一步完成识字与预译，入库回填后有框默认 `PROCESSED` 显示、无框预存译文默认 `EXCLUDED` 留原图，跳过 `batch_item_translation`。
- **术语与审校**：新图已在导入准备完成跨页译名统一时，`glossary` 直接沉淀该结果，`translation` 审校仅处理客观 `warnings`，跳过纯文本分散采样循环；已有 `.image` 资产按 `translation` 常规翻校。
- **写回与视觉 QA**：成图、无框启禁、OCR 纠错与视觉 QA 统一在「写回与验证」执行；仅纯文本翻校时不自动成图，要求生成/交付译图或核查排版效果时进入「写回与验证」。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序：

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批整体封为一个 `.image` 资产（单图亦封包），不扫描游戏其余图片|
|当前格式 `.image`|直接翻校或写回；需编辑且缺准备目录时按 [维护、精修与迁移指南](references/migration.md) 展开|
|非空补丁缺 `patch.mask` 或含 `backgroundColor` 的旧包|按 [维护、精修与迁移指南](references/migration.md) 在工作区无损转换，核对后切换资产|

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

- **补齐缺口**：先告知用户待更新的共享依赖与模型（全套约 123 MB，跨工程复用），再在独立调用中只补缺项（`await uv.run(['add', ...missingPip])`、`await image.prepare_models()`），从**下一次** `workspace_run` 生效。
- **设备与降级**：默认自动选 GPU/CPU（故障自动降级 CPU 并按 `runtime.fallback` 说明）；仅指定或排障时强制 CPU（`scan` 第 3 参传 `'cpu'`，其余传 `{ device: 'cpu' }`）。

## 1. 几何扫描与请求打包

按作品或交付范围分批，构造单段资产主名 `name`（不含 `/`）与自然页序 `sources`（`{ path, relativePath }`，POSIX 路径、保留扩展名）。加载 `writing-guide` 与 `writing-guide/references/translation.md`（既有术语与称谓精简填入 `context`），同轮完成扫描、请求打包并保存 `work/image/import-plan.json`；**禁止重扫**（会改变 `pageId`）。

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

## 2. 单页并发识图与预译

本步不筛选译或不译：有字区域全部转写并预译，仅滤除无字画稿误检。调用 `batch_llm_request({ model_usage: 'batch_translation', thinking_downgrade: true, request_file })`：

1. **探针与并发**：`session.probeFile !== null` 时先跑探针并调 `await image.collectRecognize('work/image/recognize', probeResultFile)` 预检；通过后再跑 `session.requestFile`，将新 `result_file` 传入 `collectRecognize` 汇总（会话自动合并历史结果，传单个路径或路径数组均兼容）。
2. **结果处置**：
   - `noImage === true`（纯文本模型或通道拒图）或用户停止：立即中止并如实报告。
   - `retryFile !== null`：用 `retryFile` 仅重跑失败页并追加重收（最多续跑 2 次）；仍失败的个别页按 `failedPages[].refFile` 与 `sheetFiles` 局部看图补齐或记因，不重跑成功页。
   - `complete === true`：进入下一步。

## 3. 一致性拧齐、消字封包与回填

1. **跨页一致性与术语表准备**（多页时）：一次性纯文本扫查 `collected.batches[].translations` 中气泡与长段正文的专名、称谓与标点（`……` vs `...`）分裂项，按高频正写与语境就地统一 `dst`（跳过拟声词、页码与杂项，**不回看原图或裁剪放大纠错 OCR**），同时沉淀术语表候选，将最终 `collected` 保存至 `work/image/recognize-merged.json`；条目回填完成后直接提交该术语表，不再重扫全量条目。
2. **消字与封包**：读取 `import-plan.json` 与 `recognize-merged.json`，按 `collected.batches[i].selected`（零候选页传 `[]`）调 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`（`options` 可选 `{ readingDirection, spreadPageIds, device }`；`spreads` 按 `scan.pages` 映射为 `spreadPageIds`，未命中报错），保留 `scan.directory` 与返回的 `directory`（`preparedDir`）至交付完成。
3. **提交资产**：核对 `packed.pages` 与来源页数一致后，按 `project-operation` 单独提交 `files.creates`（更新走 `files.replaces`）。
4. **回填工程条目**：资产提交生效后重读 `items` 与 `recognize-merged.json`，调 `image.buildImportUpdates(packedBatches, collected, items)`（`packedBatches` 项含 `{ name, asset_path, directory }`），核对 `stats.unmatched === 0 && stats.mismatched === 0` 后提交 `items.updates`（气泡写 `dst` 置 `PROCESSED`，无框写预译 `dst` 显式保持 `EXCLUDED`，已继承非空译文保留原译文与原状态）。

# 原稿与条目

工程仅导入当前版式（备用整泡/子格留包内，`row_number` 为包内 `items.json` 0 基位置，可能不连续）；已有 `.image` 资产入库默认有框 `NONE`、无框 `EXCLUDED`。

**内容取舍**（审校与视觉 QA 共用；独立封面、UI 或用户指定范围时以用户要求为准；**不分有框无框、不限字体或底色，统一按文本职能裁决**）：

|处置|文本职能与典型范围|
|---|---|
|应译（`PROCESSED`）|对白、独白、心声、旁白、导语、回忆、后记、低语与手写吐槽；纯底或清晰印刷的章节/话数/作品标题、时间地点说明、人物/设定简介、剧情梗概、卷间作者专栏；推进剧情或笑点的画面内可读文字（传单、信件、纸条、手机短信、屏幕新闻、关键名牌与告示）|
|保留原图（`EXCLUDED`）|拟声/拟态/特效氛围字，视觉主导的超大艺术字与手绘装饰字（尤其压复杂画稿或拆碎大字）；与剧情无关的背景环境字（店招、包装、服饰、车身字等）；分镜外出版杂项（页边广告长栏、页码、整页制作人员/版权声明、水印、刊名）；画稿误检，以及消字明显损画的非核心字|

- **边界与阶段**：连贯成句、多行或成段正文（非出版广告/版权声明）均按应译处理；零星孤立短词难辨用途时留原图。纯文本审校不看原图、仅改文本证据确凿项，疑似 OCR 错读与无框最终启禁统一在「写回与验证」看图确认。
- **换行与空格**：段内默认自动折行；多段无框正文用单 `\n` 分段（排版按原图段距留白），框内标题、宣传框或气泡需强制分列/空行拆组时可用 `\n` 或 `\n\n`；保留有效空格，不用空格代标点或换行；`PROCESSED` 空译文仅消字。
- **标点规范**：省略号统一 `……`，句末无句逗号不补，竖排连续问叹号正常输入。

# 写回与验证

## 1. 首轮 QA 成图与计划

提交全部工程变更（含审校要求时此步先收敛客观 `warnings`），同轮获取写回快照、渲染首轮 QA 图（每次用新输出目录）并保存 `work/image/qa-plan.json`：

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
console.log({ pages: qaPlan.totalPages, shards: qaPlan.shards.map((s) => s.shardId) });
```

|目的|`render` 选项|返回目录|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds`|`output_path`、`bilingual_output_path`|

- 返回路径**均为目录**，看图只传 `readQaShard` 的 `imageFiles`（条漫已切段）；先核对 `report.path`。

## 2. 全册视觉 QA

视觉 QA 统一由子代理在隔离上下文中执行，主代理不直接查看 QA 批次图。

### 派发子代理（主代理）

一次性调 `subagent({ prompts })` 派发全部 `qaPlan.shards`（哪怕仅 1 片），按以下 4 行样板填参（**勿复述技能规则，勿禁用 `packageRepairs`**）：

```text
先调 read_skill("image")，按「全册视觉 QA」验收分片 <shardId>（首轮直接调 image.readQaShard；按「内容取舍」启禁条目、核查连体泡分布与视觉硬伤，不对正常译文润色）。
输入：<qaPlan 路径，首轮为 work/image/qa-plan.json>；目标语言：<语言>；称谓要点：<要点>。
产物：逐批追加至 ${ws.workDirectory}/qa-result.jsonl；确定性改包写 packageRepairs，需重划格界或偶现 OCR 漏检记 unresolved。
仅回报完成状态、产物路径与精简统计。
```

### 逐批看图与增量落盘（子代理）

1. **首批合并**（单脚本完成）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const shard = image.readQaShard(qaPlanPath, shardId, await ws.readDataset('items'));
console.log({ shardId: shard.shardId, batches: shard.batches.length, unbound: shard.unboundEntries, glossary: (await ws.readDataset('glossary')).length });
console.log((await readFile('project-knowledge.md', 'utf8').catch(() => '')).slice(0, 800));
console.log(shard.batches[0].compactText);
await Promise.all(shard.batches[0].imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批推进**（每批同脚本追加 1 行 JSONL 至 `${ws.workDirectory}/qa-result.jsonl` 并输出下一批，末批写完即结束）：

```js
import { appendFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

await appendFile(`${ws.workDirectory}/qa-result.jsonl`, JSON.stringify({ reviewedPages: ['book/01.jpg'] }) + '\n');
const next = image.readQaShard(qaPlanPath, shardId, await ws.readDataset('items')).batches[nextIndex];
if (next) {
  console.log(next.compactText);
  await Promise.all(next.imageFiles.map((f) => ws.emitImage(f)));
}
```

- **看图门闩**：每页仅看 1 次，总看图次数 `<= shard.batches.length`（`imageFiles` 为空为续传文字，勿重发图）；禁读包内底层目录、扫描中间文件或脚本源码，禁裁剪缩放、联网查原文或调用 `inspectGroup`。

JSONL 每行对象字段（`reviewedPages` 必填，无记录的可选字段整键省略）：

```json
{"reviewedPages":["book/01.jpg"],"itemUpdates":[{"item_id":12,"status":"PROCESSED","reason":"启用旁白"},{"item_id":15,"dst":"修正译文","status":"PROCESSED","reason":"补漏字"}],"packageRepairs":[{"asset_path":"book.image","action":"setTextColors","params":[{"pageId":"<完整UUID>","regionId":"r0002","textColor":[255,255,255]}]}],"acceptedMinor":["book/01.jpg r0003 轻微碰边"],"unresolved":[{"asset_path":"book.image","pageId":"<完整UUID>","path":"book/01.jpg","regionId":"r0005","issue":"未预拆连体泡需重划格界"}]}
```

|字段|结构与约束|
|---|---|
|`reviewedPages`|已核页面路径数组，如 `["book/01.jpg"]`|
|`itemUpdates`|`[{ item_id, dst?, status?, reason? }]`；**启用准确预译时仅传 `{ item_id, status: "PROCESSED" }`，严禁复述抄写 `dst`**（防长段截断）；无需改动项直接省略|
|`packageRepairs`|`[{ asset_path, action, params, postTranslations? }]`（`postTranslations` 为 `[{ message, dst, status? }]`）；`splitBubble`/`mergeBubble` 的 `params` 为单对象 `{ pageId, regionId }`，其余为对象数组（均含完整 `pageId` 与真实 `regionId`，**禁传多边形**）|
|`acceptedMinor`|放行轻微瑕疵简述数组|
|`unresolved`|`[{ asset_path, pageId, path, regionId, issue }]`；记未拆连体泡或格界有误需重划格界的项（填真实单个 `regionId`，禁逗号拼接）、跨分片争议，以及常规流程不手画框的偶现 OCR 漏检（`regionId` 填 `""`，写明位置与原文概要）|

### 判定与参数式修复梯队

按「内容取舍」对照左原图、右译图与 `compactText`，**优先条目修改（0 换包），其次一次性确定性改包，严禁开放式试探**：

|检查项 / 画面观察|判定与一步解法|
|---|---|
|青细框（`EXCLUDED` 原图保留）|按方位与 `srcFs` 对照左图确认内容与职能：仅当符合「内容取舍」的应译标准时启用（预译准确只改 `status: "PROCESSED"`，有误再附完整 `dst`）；看不清左图原字、属拟声/艺术装饰字或压复杂画稿的拆碎大字保持原图，**严禁仅凭 `compactText` 盲目启用**|
|连体气泡文本分布（必查）|① 已拆子格（`rXXXX-1/-2`）失衡、跨格串句或逆序 → **纯改 `itemUpdates`** 重分或对调各格 `dst`；<br>② 单泡误拆断句 → `mergeBubble`（附 `postTranslations`）；<br>③ 未拆连体泡多泡合排（全挤一泡、副泡留空）、格界有误或标有 `ORPHAN_SPLIT` 且左图确缺子格 → 记 `unresolved` 重划格界（`splitBubble` 仅用于撤回已合整泡）|
|已译区与相邻无框|对照左图修正明显 OCR 误读（专名、词义、引号偏差，直接经 `itemUpdates` 改 `dst`）；属不译项或消嵌明显损画的非核心无框设 `EXCLUDED` 还原原图；拆碎的相邻无框由主区填完整译文，被吸收邻区设 `PROCESSED` + `dst: ""`（仅消字）|
|黄粗框 `translation_incomplete` / `EXTREME_SMALL`|缺译文补译或设 `EXCLUDED`；`EXTREME_SMALL` 删硬换行 `\n`、精简译文、查串框或设 `EXCLUDED`，**禁锁高字号试排**|
|红粗框 `erase_failed` / `layout_no_fit`|`erase_failed` 非核心设 `EXCLUDED`，必译项用 `editRegions` 切 `erase: 'contour' \| 'auto'`；`layout_no_fit` 删硬换行、精简译文或排除误框（**禁锁字号试排**），仍不足再拆泡|
|融色、歪斜与单字巨字|彩底融色用 `setTextColors` 一次给 `[0,0,0]`/`[255,255,255]` 或同页正常色；明显误倾用 `setAngles` 传 `0` 归正；大泡单字巨字用 `setFontSizes` 按同页常规字号一次性封顶|

- **必须修复（禁入 `acceptedMinor`）**：漏译青细框应译正文、明显 OCR 误读、连体气泡分布失衡/串序/多泡合排、串页串框、未擦原字、跨框线、LOGO 擦毁叠字、彩底融色、`EXTREME_SMALL`、黄红框及明显残笔/误擦。
- **允许放行（可记入 `acceptedMinor`）**：不影响辨读的轻微碰边、轻微角度/色差偏差及细小网点瑕疵。
- **常规流程禁手绘多边形**：禁用 `inspectPage`、多边形调掩码与新建补录；偶现 OCR 漏检记入 `unresolved`（`regionId: ""`）留待交付说明汇报，消字受限非核心区直接设 `EXCLUDED` 止损，仅用户要求精修时按 [维护、精修与迁移指南](references/migration.md) 处理。

### 收拢与强制闭环（主代理）

对全部 `status === 'completed'` 的 `${work_dir}/qa-result.jsonl` 调 `image.mergeQa(qaPlanPath, resultFiles)`：

- **`complete === true`**：免重看首轮图，核对跨分片称谓一致后进入「合批提交」。
- **`complete === false`（禁跳过破损项交付）**：重派异常分片或补查 `missingPages`；修正或看对应对照图仲裁 `itemConflicts`/`issues`；分类处置 `unresolved`——连体泡重划格界按「修复资产」闭环，难修且收益极低项设 `EXCLUDED` 还原原图，`regionId === ""` 的偶现 OCR 漏检不补画框、直接收录至交付说明；通道拒图或用户停止时如实报告未覆盖范围。

## 3. 合批提交与资产修复

### 合批提交

按序执行（跳过无变更步，每次写后重读快照）：

1. 从 `itemUpdates` 仅提取 `{ item_id, dst?, status? }`（**剔除 `reason`**），绑定最新 `fp` 提交 `items.updates`。
2. 同资产全部改包完成后，按 `project-operation` 单独提交 `files.replaces`（`inheritance_mode: 'inherit'`），记录 `repairedPages = [{ asset_path, pageId }]`。
3. 核对继承回执，重读受影响资产最新 `items`，按 `src === message` 绑定最新 `fp` 并将 `postTranslations` 显式带 `status: 'PROCESSED'` 提交 `items.updates`。

### 修复资产（仅主代理）

一律通过下列脚本入口修改，**禁止手改包内 JSON 或掩码文件**。同资产按「分格 → 重擦 → 属性」依次用新目录与归档路径（成功更新 `preparedDir`）；末尾为 `repartitionAndPack` / `editRegions` 直接取其 `package`，其余调 `image.pack(preparedDir, archivePath)`，只提交最终归档。

- **分格切换与重划**：
  1. **合泡 / 撤回合泡**：单泡误拆调 `mergeBubble(preparedDir, { pageId, regionId })`，撤回已合整泡调 `splitBubble`（仅对含备用整泡的组返回 `status: 'prepared'`）。
  2. **未拆连体泡或格界重划**：用同次 `scanDir` 调 `inspectGroup(scanDir, { pageId, group }, previewPath)`；返回的 `lines[]` 含 `{ textBoxId, boxNorm }`（`0~1000` 归一化 `[x1, y1, x2, y2]`）。**左右/上下清晰分离的双联泡直接按 `boxNorm` 坐标簇分格，无需看图**；仅框交错难分时再 `ws.emitImage(previewPath)`。
  3. 按阅读序构造 `parts`（`{ textBoxIds, translate?: true, message? }`；每格非空、每 `textBoxId` 恰出现一次、注音随正文、新/重组子格填非空 `message`），调 `repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`（仅适用于 `bubble` 组；缺 `scanDir` 见 [维护、精修与迁移指南](references/migration.md)）。

|动作|调用与约束|
|---|---|
|原区重擦|`editRegions(preparedDir, [{ pageId, regionId, erase }], outDir, archivePath)`；仅切 `'auto'` / `'contour'`（整泡自动展开至子格）|
|封顶字号|`setFontSizes(preparedDir, [{ pageId, regionId, fontSize }])`；整数 `>= 4` 或 `null` 恢复自动，仅大泡单字封顶，**禁试排**|
|角度归正|`setAngles(preparedDir, [{ pageId, regionId, angle }])`；顺时针 `(-180, 180]`，`0`/`null` 归正|
|调整字色|`setTextColors(preparedDir, [{ pageId, regionId, textColor }])`；`[r, g, b]`|

## 4. 整册交付与定点复核

常规 QA 上限 **1 轮整册 + 最多 1 次定点复核，严禁第 3 轮看图**：

1. 完成首轮合批提交后调 `generateFiles()`，全资产执行 `render({ mode: 'deliver' })`（得 `deliverTargets`），再调 `image.diffQaReports('work/image/qa-plan.json', deliverTargets, repairedPages)` 合并客观触发源（`repaired` ∪ `failure` ∪ `new_small_font` ∪ `extreme_small_font`）：
   - `totalPages === 0`：直接核对最终 `report.json` 并交付。
   - `totalPages > 0`：仅对 `diff.pagesByAsset` 调 `render({ mode: 'qa', pageIds })` + `image.planQa`（保存至新计划路径如 `work/image/qa-recheck-plan.json`，不覆盖首轮计划），按「全册视觉 QA」派发子代理做 1 次定点复核并收拢。
2. 定点复核无碍时直接复用 `deliverTargets`；需收口修正的完成合批提交（难修项设 `EXCLUDED` 止损），重取 `generateFiles()` 后**仅重渲受影响资产的整册 `deliver`**。
3. 交付前须逐项确认（中断按 `project-operation` 补齐，失败残留不作终稿）：
   - 客观 `warnings` 已复核处置（误报留说明，不捏造译文迎合规则）；
   - 成果来自最新快照的整册 `deliver`（非选页预览），单双语与来源页一一对应；
   - 核对最终 `report.json` 统计与各 `reason`（失败回退勿报成功）。

# 交付说明

按 `project-operation` 合并各资产最新 `output_path` 与 `bilingual_output_path` 下的 `<资产主名>/<相对页路径>` 子目录交付（勿再套资产名，中间产物留工作区），汇报：

- **交付概览**：单双语目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败、低字号与极低字号数）。
- **异常与放行**：按页列出未译、消字/排版失败、`EXTREME_SMALL`、OCR 漏检与止损留原图的 `regionId`（或位置）及原因，简述放行瑕疵。
- **处理覆盖**：阅读方向/双页、导入识图与一致性覆盖、视觉 QA 覆盖（子代理分片数、`unresolved` 处置与定点复核页数；未看图说明原因与影响）。
- **精修提示**：无框艺术字、拟声与背景装饰字默认保留原图，OCR 漏检补录、手调多边形掩码或逐区样式精修耗时且收益不定，需要时请指定页面或问题。
