---
name: image
description: 翻译、审校、分析、修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产在各阶段的处理方法。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入（自定义覆盖须保留同包全部 `.mjs` 与 `.py` 文件）。区域类型全链路统一为 `bubble`（气泡）与 `block`（无框）。

技能加载后提醒用户使用「GPT/Gemini」等视觉能力较强的模型以获得更佳效果。

按需渐进加载的包内参考（常规流程无需提前读取）：

|参考文件|读取时机|
|---|---|
|[视觉 QA 执行指南](references/qa.md)|仅 QA 子代理在「写回与验证」中按派发指令直接读取|
|[维护、排障与精修指南](references/maintenance.md)|仅当 QA 返回非空 `repairsByAsset`、识图 2 次续跑仍失败或需设备排障、维护/迁移已有 `.image` 资产，或用户显式指定页面/逐区样式精修时，由主代理按需读取|

阶段例外：

- **导入准备**：新图经 `batch_llm_request` 对全部有字区域一步完成识字与预译，入库回填后 `bubble` 默认 `PROCESSED` 显示、`block` 预存译文默认 `EXCLUDED` 留原图，跳过 `batch_item_translation`。
- **术语与审校**：新图已在导入准备完成跨页译名统一时，`glossary` 直接沉淀该结果，`translation` 审校仅处理客观 `warnings`，跳过纯文本分散采样循环；已有 `.image` 资产按 `translation` 常规翻校。
- **写回与视觉 QA**：成图、`block` 启禁、OCR 纠错与视觉 QA 统一在「写回与验证」执行；仅纯文本翻校时不自动成图，要求生成/交付译图或核查排版效果时进入「写回与验证」。

> **主代理不看图原则**：常规自动翻译流程下，主代理全程不查看原图、参考图、切片或 QA 图；全册视觉核验由隔离的 QA 子代理完成。仅在触发 [维护、排障与精修指南](references/maintenance.md) 所列例外情形时按需局部看图。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序：

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批整体封为一个 `.image` 资产（单图亦封包），不扫描游戏其余图片|
|当前格式 `.image`|直接翻校或写回；需改包维护时按 [维护、排障与精修指南](references/maintenance.md) 展开|
|旧契约 `.image`（缺 `patch.mask`、含 `backgroundColor` 或 `kind: "unframed"`）|按 [维护、排障与精修指南](references/maintenance.md) 在工作区无损迁移，核对后切换资产|

- **格式约束**：支持静态 PNG/JPEG/WebP/BMP/AVIF 与单帧 GIF（不支持动图），保留原格式与透明通道，未改页原字节直通。
- **阅读方向与双页**（仅凭来源、目录/文件名与尺寸判断，不看图）：
  - 明确分镜顺序时记 `readingDirection`（`'rtl'` 右向左、`'ltr'` 左向右；日漫单行本默认 `'rtl'`，美/法/韩漫或条漫按实际取 `'ltr'`）；独立图、UI 或混向时省略。
  - 已定 `readingDirection` 且文件名标合页（如 `012-013.jpg`），或目录/命名标双页且 `W/H >= 1.5` 时，将 `relativePath` 记入 `spreads`。

# 导入准备

## 环境与模型

首次扫描、准备或成图前，在独立 `workspace_run` 检查缺口（仅成图可省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';
console.log({ missingPip: uv.missing(image.PIP_DEPENDENCIES), missingModels: image.missing_models() });
```

- **补齐缺口**：先告知用户待更新的共享依赖与模型（全套约 170 MB，跨工程复用），再在独立调用中只补缺项（`await uv.run(['add', ...missingPip])`、`await image.prepare_models()`），从**下一次** `workspace_run` 生效。
- **设备策略**：仅 `image.scan`、`image.prepareAndPack`、`image.editRegions` 支持在末尾选项对象传入 `{ device }`；未指定时省略，仅在用户要求指定设备或排查异常时显式传入：
  - `'auto'`（默认）：自动启用独显或 macOS GPU，不可用时自动回退 CPU（出现 `runtime.fallback` 时向用户说明原因）。
  - `'gpu:<序号>'`：按 `0` 起算指定物理显卡（不限独显），失败直接报错且不回退 CPU。
  - `'cpu'`：强制纯 CPU。

## 1. 扫描与请求打包

按作品或交付范围分批，构造单段资产主名 `name`（不含 `/`）与自然页序 `sources`（`{ path, relativePath }`，POSIX 路径、保留扩展名）。加载 `writing-guide` 与 `writing-guide/references/translation.md`（既有术语与称谓精简填入 `context`），同轮完成扫描、识图打包并保存 `work/image/import-plan.json`；**禁止重扫**（会改变 `pageId`）。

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

## 2. 并发识图与预译

本步专注转写与预译（不筛选译或不译，无字误检按空 `src` 自动滤除）。调用 `batch_llm_request({ model_usage: 'batch_translation', thinking_downgrade: true, request_file })`：

1. **探针与并发**：`session.probeFile !== null` 时先跑探针并调 `await image.collectRecognize('work/image/recognize', probeResultFile)` 预检；通过后再跑 `session.requestFile`，将新 `result_file` 传入 `collectRecognize` 汇总（会话自动合并历史结果）。
2. **结果处置**：
   - `noImage === true`（纯文本模型或通道拒图）或用户停止：立即中止并如实报告。
   - `retryFile !== null`：用 `retryFile` 仅重跑失败页并追加重收（最多续跑 2 次）；仍失败的个别页按 [维护、排障与精修指南](references/maintenance.md) 兜底，不重跑成功页。
   - `complete === true`：进入下一步。

## 3. 统一译名、消字封包与回填

1. **跨页一致性与术语准备**（多页时）：纯文本一次性扫查 `collected.batches[].translations` 中专名、称谓与标点（如 `—` vs `～`）分裂项，就地统一 `dst` 并沉淀术语表候选，保存最终 `collected` 至 `work/image/recognize-merged.json`（不回看原图）；回填完成后直接提交术语表。
2. **消字与封包**：读取 `import-plan.json` 与 `recognize-merged.json`，按 `collected.batches[i].selected`（零候选页传 `[]`）调 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`（`options` 可选 `{ readingDirection, spreadPageIds, device }`；`spreads` 按 `scan.pages` 映射为 `spreadPageIds`，未命中报错），保留返回的 `directory`（`preparedDir`）至交付完成。
3. **提交资产**：核对 `packed.pages` 与来源页数一致后，按 `project-operation` 单独提交 `files.creates`（更新走 `files.replaces`）。
4. **回填工程条目**：资产提交生效后重读 `items` 与 `recognize-merged.json`，调 `image.buildImportUpdates(packedBatches, collected, items)`（`packedBatches` 项含 `{ name, asset_path, directory }`），核对 `stats.unmatched === 0 && stats.mismatched === 0` 后提交 `items.updates`（`bubble` 写 `dst` 置 `PROCESSED`，`block` 写预译 `dst` 显式保持 `EXCLUDED`，已继承非空译文保留原译文与原状态）。

# 原稿与条目

工程按包内 `items.json` 的 0 基位置记录 `row_number`；已有 `.image` 资产入库默认 `bubble` 为 `NONE`、`block` 为 `EXCLUDED`。

**内容取舍**（审校与视觉 QA 共用；独立封面、UI 或用户指定范围时以用户要求为准；`bubble` 与 `block` 统一按文本职能裁决）：

|处置|文本职能与典型范围|
|---|---|
|应译（`PROCESSED`）|对白、独白、心声、呐喊、旁白、导语、回忆、后记、低语、手写吐槽与人物/动作箭头注解；纯底或清晰印刷的章节/话数/作品标题、时间地点说明、人物/设定简介、导语署名、剧情梗概、卷间作者专栏；推进剧情或笑点的画面内可读文字（传单、信件、纸条、手机短信、屏幕新闻、关键名牌与告示）|
|保留原图（`EXCLUDED`）|纯拟声/拟态/特效氛围字（无完整语义的音效词），作品 LOGO 与视觉主导的超大招式艺术字（尤其压复杂画稿或拆碎大字）；与剧情无关的背景环境字（店招、包装、服饰、车身字等）；分镜外出版杂项（页边广告长栏、页码、整页制作人员/版权声明、水印、刊名）；画稿误检，以及消字明显损画的非核心字|

- **纯文本审校边界**：不看原图、仅改文本证据确凿项；疑似 OCR 错读与 `block` 最终启禁留待「写回与验证」看图确认。
- **换行与标点**：段内自动折行；多段 `block` 正文用单 `\n` 分段，需强制分列/空行拆组时可用 `\n` 或 `\n\n`；`PROCESSED` 空译文仅消字；保留有效空格，不用空格代标点或换行；竖排连续问叹号正常输入；省略号统一单全角 `…`，破折号与短拖音优先单全角 `—` 或 `～`，句末无句逗号不补。

# 写回与验证

## 1. 首轮 QA 成图与分片计划

提交全部工程变更（含审校要求时先收敛客观 `warnings`），同轮获取写回快照、渲染首轮 QA 图（每次用新输出目录）并保存 `work/image/qa-plan.json`：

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

|目的|`render` 选项|返回目录（另附 `report.path` 供核对统计与异常）|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds`|`output_path`、`bilingual_output_path`|

**手动指定排版样式**（仅在用户明确指定时启用，未指定时保持自动排版）：

|需求范围|处理方式|
|---|---|
|整册统一覆写|向 `render({ ..., style })` 传 `{ font?, fontWeight?, fontSize?, textColor?, strokeColor?, strokeWidth? }`，首轮 QA、`deliver` 与定点复核传入同一 `style`（`strokeWidth: 0` 关闭描边，`strokeColor: null` 恢复自动反色）；整册 `style` 强制覆盖包内同名字段，需逐区差异化时省略该键并改用 `setStyles`|
|逐区或按类持久化|按 [维护、排障与精修指南](references/maintenance.md) 调 `image.setStyles` 写入包内并提交 `files.replaces`|
|本机字体核名|指定非默认字体前，先调 `await image.listFonts()`，对照返回项的 `family` / `fullNames`（中文字体名常在 `fullNames`）匹配精确 `family`（缺字或未安装自动回退内置字体）；仅加粗内置字体时省略 `font`、传 `fontWeight: 700`（`100..900`）|

## 2. 派发与收拢全册视觉 QA

1. **派发子代理**：一次性调 `subagent({ prompts })` 派发全部 `qaPlan.shards`（哪怕仅 1 片），按以下样板填参（**勿复述技能规则，勿禁用 `packageRepairs`**）：

```text
先调 read_skill({ name: "image", path: "references/qa.md" })，按其中的视觉 QA 执行指南验收分片 <shardId>（不对正常译文润色）。
输入：<qaPlan 路径，首轮为 work/image/qa-plan.json>；目标语言：<语言>；称谓要点：<要点>。
产物：逐批追加至 ${ws.workDirectory}/qa-result.jsonl。
仅回报完成状态、产物路径与精简统计。
```

2. **收拢与强制闭环**：对全部 `status === 'completed'` 的 `${work_dir}/qa-result.jsonl` 调 `image.mergeQa(qaPlanPath, resultFiles)`：
   - **`complete === true`**：免重看首轮图，核对跨分片称谓一致后进入下一步。
   - **`complete === false`（禁跳过破损项交付）**：重派异常分片或补查 `missingPages`；修正或按需看对应 QA 图仲裁 `itemConflicts`/`issues`；处置 `unresolved`（难修且收益极低项设 `EXCLUDED` 还原原图，`regionId === ""` 的偶现漏检不手画框、收录至交付说明）；通道拒图或用户停止时如实报告未覆盖范围。

## 3. 合批提交、定点复核与最终交付

常规 QA 上限 **1 轮整册 + 最多 1 次定点复核，严禁第 3 轮看图**：

1. **合批提交**（跳过无变更步，每次写后重读快照）：
   - 从 `itemUpdates` 仅提取 `{ item_id, dst?, status? }`（**剔除 `reason`**），绑定最新 `fp` 提交 `items.updates`。
   - **若 `repairsByAsset` 非空**：先读取 [维护、排障与精修指南](references/maintenance.md) 完成改包与 `files.replaces`（`inheritance_mode: 'inherit'`），并记录 `repairedPages = [{ asset_path, pageId }]`。
2. **整册交付与客观定点复核**：
   - 调 `generateFiles()`，全资产执行 `render({ mode: 'deliver' })`（得 `deliverTargets`），再调 `image.diffQaReports('work/image/qa-plan.json', deliverTargets, repairedPages)`：
     - `totalPages === 0`：直接核对最终 `report.json` 并交付。
     - `totalPages > 0`：仅对 `diff.pagesByAsset` 调 `render({ mode: 'qa', pageIds })` + `image.planQa`（保存至新计划路径如 `work/image/qa-recheck-plan.json`），按上节派发子代理做 **1 次**定点复核并收拢。
   - 定点复核无碍时直接复用 `deliverTargets`；需收口修正的完成合批提交（难修项设 `EXCLUDED` 止损），重取 `generateFiles()` 后**仅重渲受影响资产的整册 `deliver`**。
3. **交付前确认**：
   - 客观 `warnings` 已复核处置（误报留说明）；
   - 成果来自最新快照的整册 `deliver`，单双语与来源页一一对应；
   - 核对最终 `report.json` 统计与各 `reason`（失败回退勿报成功）。

# 交付说明

按 `project-operation` 合并各资产最新 `output_path` 与 `bilingual_output_path` 下的 `<资产主名>/<相对页路径>` 子目录交付（勿再套资产名，中间产物留工作区），汇报：

- **交付概览**：单双语目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败、低字号与极低字号数）。
- **异常与放行**：按页列出未译、消字/排版失败、`EXTREME_SMALL`、偶现漏检与止损留原图的 `regionId`（或位置）及原因，简述放行瑕疵。
- **处理覆盖**：阅读方向/双页、识图与一致性覆盖、视觉 QA 覆盖（子代理分片数、`unresolved` 处置与定点复核页数；未看图说明原因与影响）。
- **精修提示**：无框艺术字、拟声与背景装饰字默认保留原图；漏检补录、手调多边形掩码或逐区样式精修耗时且收益不定，需要时请指定页面或问题。
