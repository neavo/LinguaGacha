---
name: image
description: 翻译、审校、分析或修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供静态图片、漫画与 `.image` 资产的端到端处理方法。脚本统一从 `@lg-skill/image/scripts/image.mjs` 导入；自定义覆盖须保留同包全部 `.mjs` 与 `.py` 文件。

加载后提醒用户「使用 GPT-6.3-Astra 等视觉能力较强的模型以获得更佳效果」。

阶段例外（调整公共流程以集中核对整页原图与译图）：

- **写回 QA 前不主动看图**：识字图集经 `batch_llm_request` 消费；总页数 `> 20` 的整册 QA 按批调用 `subagent` 做有限范围快速检查。写回 QA 前跳过 `glossary` 原稿图像核验，将 `translation` 的「可见文本补漏」移至整册 QA。
- **翻校暂定**：翻译与纯文本审校期间不启用初始 `EXCLUDED` 的无框文字；依赖画面的称谓、指代、场景与特殊读音先暂定或记未决，留待整册 QA 核实（已有工程保留既定结果）。
- **QA 只看一次整页对照图**：整册 QA 每页仅看一次整页对照图并结合快照 `src` 快速裁决，严禁二次翻查原图或识字图集，严禁自写脚本对任何图片做局部裁剪、重新拼图或缩放。
- **流程终点**：仅翻译或审校按 `translation` 结束并说明待视觉核实项；需生成或交付译图时按 `project-operation` 进入「写回与验证」。

# 来源调查

按 `project-operation` 确认处理范围、封包批次与页序：

|材料形态|处理入口|
|---|---|
|独立图片、扫描漫画、用户指定的游戏图片|同批整体封为一个 `.image` 资产（单图亦封包），不扫描游戏其余图片|
|当前格式 `.image`|直接翻校或写回；需编辑且缺准备目录时按[维护与迁移指南](references/migration.md)展开|
|非空补丁缺 `patch.mask` 或含旧字段 `backgroundColor` 的旧包|按同一指南在工作区无损转换，核对后替换资产|

- **格式与透明底**：支持静态 PNG/JPEG/WebP/BMP/AVIF 与单帧 GIF（不支持动图）；默认保原格式与透明通道（GIF 二值透明），未改页原字节直通；QA 与定位图以棋盘格显透明底。
- **阅读方向与双页**（仅凭已有资料判断，不为此看图）：
  - 明确分镜顺序时传 `readingDirection`（`'rtl'` 右向左、`'ltr'` 左向右；与框内横竖排无关，不凭语言猜测），独立图、UI、未明或混向时省略。
  - 仅已传 `readingDirection` 且明确标为合页（如 `012-013.jpg`）时纳入 `spreadPageIds`，宽图本身不算跨页。

# 导入准备

## 环境与设备

首次扫描、消字、成图或定位前，在独立 `workspace_run` 检查缺口（仅成图或定位时省略 `missingModels`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';
console.log({ missingPip: uv.missing(image.PIP_DEPENDENCIES), missingModels: image.missing_models() });
```

- **补齐依赖**：无缺口直接继续；有缺口先告知用户需下载或更新共享依赖与模型（全套约 108 MB，跨工程复用），再在独立调用中只补缺项（`missingPip` 非空执行 `await uv.run(['add', ...missingPip])`，模型缺失执行 `await image.prepare_models()`）。安装从**下一次** `workspace_run` 生效，失败报原始错误。
- **设备与租约**：默认省略设备（自动选独显/macOS GPU，其余走 CPU）；脚本内管理不可重入 `gpu` 租约，外层勿重复申请或排队重启；WebGPU 故障自动降级 CPU，沿用结果并按 `runtime.fallback` 说明。仅指定或排障时强制 CPU：`scan(sources, scanDir, 'cpu')`，以及 `prepareAndPack`、`repartitionAndPack`、`editRegions` 末尾传 `{ device: 'cpu' }`。

## 扫描、识字与封包

按作品或交付范围分批，每批按页序构造 `sources`（`{ path, relativePath }`，POSIX 路径、保原扩展名）与单段资产主名 `name`（不含 `/`）。多批同轮一次扫完全部批次并汇总为**唯一识字会话**，封包同样一次依次完成。

### 1. 几何扫描与识字清单

将计划写入 `work/image/import-plan.json` 复用；**禁止重扫**（会改变 `pageId`）。`recognition.sheets === 0` 时跳过识字，直接以空选区封包。

```js
import { writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const batches = [{ name: 'book', sources, options: {} }]; // 按需填 readingDirection / spreads
const scans = [];
for (const b of batches) {
  scans.push({ name: b.name, options: b.options, scan: await image.scan(b.sources, `work/image/${b.name}/scan`) });
}
const recognition = image.createRecognition(scans.map((x) => x.scan.directory), 'work/image/recognize');
await writeFile('work/image/import-plan.json', JSON.stringify({ scans, recognition }, null, 2));
console.log({ batches: scans.map(({ name, scan }) => ({ name, pages: scan.pages.length, sheets: scan.sheets, runtime: scan.runtime })), recognition });
```

### 2. 批量识字与核对

低开销常规自动步骤，连续推进，**不向用户弹窗确认费用**。默认调 `batch_llm_request({ model_usage: 'batch_translation', thinking_downgrade: true, request_file })`，再调 `image.readRecognition(recognition.directory, resultFiles)` 核对摘要（打印时省略各批 `selected`）：

- **探针与复用**：`probeRequestFile === null`（`<= 4` 张）或本会话已验证通道支持图像时直接提交 `requestFile`；否则先提交 `probeRequestFile` 并核验 `[probe.result_file]`（`pendingSheets > 0`、`complete === false` 属正常），`issues` 为空即提交 `restRequestFile`，最后合并全部有效 `result_file` 重读。
- **待核线索**：无框噪点已滤除；将 `droppedEmptyBubbles`（`droppedEmpty.bubble > 0` 时）与补跑后仍留的 `unresolved` 记入待核清单交整册 QA（**严禁写占位符**）。

|异常情形|判定依据|后续动作|
|---|---|---|
|用户停止|回执 `status === 'stopped'`|保留已有结果，本轮不再发起批量请求|
|通道或认证故障|工具 `isError`，或整批因 `401`/`403`/`429`/`5xx`/网络不可达失败|**不回退主控**，如实报告原始故障|
|翻译模型拒图或丢图|本次为 `batch_translation`，且命中：① `noImage === true` 或非 JSON 正文表明未收到图；② 全员结算（`status === 'done'`、`unfinished === 0`）、`resolvedSheets === 0` 且每项 `issues[].detail` 明确拒图（不单凭状态码）|不询问用户，改用 `model_usage: 'agent'` + `thinking_downgrade: true` 以 `requestFile` 整批重跑一次；重读**仅传回退结果文件**并注明（仅回退一次）|
|主控不支持图像|改用 `agent` 后仍命中上述拒图或丢图|停止导入，明确告知当前通道不支持图像输入|
|局部失败、非 JSON 或缺键|不属上述情形且 `retryRequestFile !== null`|沿用当前通道补跑 `retryRequestFile` 一次并合并重读（探针补跑通过即交 `restRequestFile`）；余留 `unresolved` 记待核清单|

### 3. 消字与封包

- 读 `import-plan.json` 与对应 `recognized.batches[i].selected`（无图集传 `[]`），依次调 `image.prepareAndPack(scan.directory, selected, outDir, archivePath, options)`；传 `spreads` 时按 `scan.pages` 映射 `relativePath` 为 `spreadPageIds`（未命中报错）。
- 核对各批 `packed.pages` 与来源页数一致后交 `project-operation` 识别提交（已有资产走「更新文件」）；保留各批 `scan.directory`、`recognition.directory` 与最新 `packed.directory` 至交付完成。

# 原稿与条目

工程仅导入当前版式，备用整泡或子格留包内无需手动互斥；`row_number` 为包内 `items.json` 从 `0` 开始的记录位置（可能不连续）。

|区域与初始状态|翻译与纯文本审校|整册 QA|
|---|---|---|
|`bubble`，`NONE`|按阅读顺序翻译；仅排除凭原文可确定的广告、页码和乱码，其余先译|核对对白归属、连体气泡衔接与特殊读音|
|`unframed`，`EXCLUDED`|暂留原图，不凭文字单独启用|结合整页对照图与已有 `src` 取舍；应译内容填译文并设 `PROCESSED`，其余保持排除|

- **内容取舍**（以作品信息价值为准，不以字数或完整度决定）：
  - **应译**：对白、独白、心声、框内或独立白底音效、分镜旁白、时间地点、手写吐槽、搞笑警示、章节标题、人物简介与剧情梗概。
  - **视画面判断**：对剧情、笑点或理解场景有用的招牌、屏幕、纸条、海报；封面、UI 与透明底主体文字按用户范围处理。
  - **排除**：出版杂项（栏眉作品名、页边人物条、编者导语、广告、社媒引导、下期预告、版权声明）与装饰噪声（无框手绘拟声拟态、氛围艺术字、背景杂字、页码、水印、扫描标记、孤立残片与乱码）。
- **文本与排版**：
  - 默认自动折行，仅标题/宣传框等需固定分行时用 `\n`（竖排单 `\n` 换列对齐上缘、`\n\n` 留空列拆组）。
  - 保留有效空格，不用空格替代标点或换行；`PROCESSED` 且空白译文仅消字；句中自然用标点，原文句末无句逗号不补；竖排连续问叹号正常输入。

# 写回与验证

## 生成成图与报告

先提交工程变更，再同轮获取写回快照、成图并保存 `work/image/qa-plan.json`（每次使用尚不存在的新输出目录）：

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

|目的|`render` 选项|返回路径|
|---|---|---|
|首轮整册核验|`mode: 'qa'`，省略 `pageIds`|`qa_path`|
|定点复核|`mode: 'qa'`，非空不重复 `pageIds`，按需传 `fontSizes`|`qa_path`|
|最终交付|`mode: 'deliver'`，省略 `pageIds` 与临时字号|`output_path`、`bilingual_output_path`|
|同时生成|`mode: 'all'` 或省略 `mode`|上述全部路径|

每次先读 `report.path` 指向的 `report.json` 做体检：`files[]` 含 `pageId`/`path`/`qa`/`entries[]`（`regionId`/`row`/`kind`/`output`，成功附 `fontSize`，失败附 `reason`）；`summary` 含 `translated`（含仅消字）、`eraseOnly`、`originals`（主动保留加失败回退，勿全算漏译）、`failures` 与 `smallFontCount`（`fontSize <= 12`）。

## 整册 QA

### 1. 分流与派发

按 `qaPlan.mode` 执行（定点复核同样复用 `image.planQa`）：

|总页数|`qaPlan.mode`|执行与收拢|
|---|---|---|
|`<= 20`|`direct`|主代理不派子代理，按 `qaPlan.pages` 直查后进入「合批提交」|
|`> 20`|`subagents`|将 `qaPlan.shards`（每片 `10–30` 页）按每批 `<= 4` 片组为 `prompts` 调用 `subagent({ prompts })` 并行派发（超过 `4` 片分多批调用），收齐全部回执后进入「子代理收拢与免复验」|

派发前先将待核线索与暂定项写入 `work/image/qa-notes.json`。`prompts` 中每条指令保持简短，仅写明四项：

- **任务边界**：有限范围快速检查（仅排查本分片明显问题、每页只看一次对照图、不做精雕细琢）
- **输入信息**：`work/image/qa-plan.json`、对应 `shardId`、`work/image/qa-notes.json`、目标语言与称谓要点
- **产物要求**：结果写至子代理 `ws.workDirectory` 下的 `qa-result.json`
- **规则入口**：先调 `read_skill("image")`；勿在指令中复述本技能规则，也无需传 `import-plan.json` 或 `preparedDir`

### 2. 快速核验流程

整册 QA 本质是**有限范围的快速体检**：只抓影响阅读与完整性的明显硬伤，**不对正常译出的条目逐句润色**，不在边缘小字上反复纠结。主代理直查与子代理共用以下三步：

1. **单次脚本绑定**：一次性读取本分片 `qa-plan.json`、`qa-notes.json`、工程 `items`（按 `file_path` 与 `row_number === entry.row` 绑定 `item_id`/`src`/`dst`/`status`，禁止数组下标）及 `glossary`/`project-knowledge.md`，仅打印紧凑清单（每条只留核对所需字段），避免输出截断引发多轮补读。
2. **只看一次整页对照图**：按每批 `<= 10` 页并发 `await Promise.all(paths.map((f) => ws.emitImage(f)))` 查看本分片全部 `qaFile`（左原图、右译图仅框 `output === 'original'`），结合快照已有 `src` 当场裁决：
   - **看图红线**：每页**仅看这一次整页对照图**；**严禁**查阅 `originals/` 原图、`recognize/sheets/` 识字图集、`layout-areas/` 或 `patches/`，**严禁**翻查 `image.json`/`scan.json`/`recognize/index.json` 等底层文件，**严禁**自写脚本对任何图片做局部裁剪、重新拼图或缩放；子代理亦**不调用** `inspectPage` 或 `inspectGroup`。
   - **当场止损**：看不清极小注音或难判定是否应译的边缘文字，直接结合语境放行或记 `unresolved`，绝不回头再看。
3. **一次落盘与精简回报**：全部看完后一次性写出产物（子代理写 `${ws.workDirectory}/qa-result.json`，直查写 `work/image/qa-progress.json`），收尾仅回报完成状态、产物路径与精简统计，不反复读写微调措辞。

|产物字段|格式与说明|
|---|---|
|`shardId` / `reviewedPages`|分片编号与已查页面 `path` 数组（须覆盖分片全部页面）|
|`itemUpdates`|`[{ item_id, dst?, status?, reason }]`；`item_id` 为正整数且至少含 `dst` 或 `status`|
|`packageRepairs`|仅填无需定位图的轻量改包：`[{ asset_path, action, params, postTranslations? }]`；`action` 取 `splitBubble`/`mergeBubble`/`editRegions`（仅纯补消字 `{ pageId, regionId, erase }`）/`setFontSizes`/`setAngles`/`setTextColors`，`params` 为对应接口载荷（含 `pageId`），`postTranslations` 为 `[{ message, dst, status? }]`|
|`highRiskPages`|`[{ asset_path, pageId, path, reason }]`|
|`acceptedMinor` / `unresolved`|放行摘要字符串数组；须主代理仲裁或定点定位（画多边形掩码、补录漏检、重划格界）的问题记 `[{ asset_path, pageId, path, regionId, issue }]`|

|画面标记与报告|快速判定与处理|
|---|---|
|青细框，无 `reason`|按 `# 原稿与条目` 核实无框与排除气泡，不借邻近误检框补字|
|黄粗框 `translation_incomplete`|补译文；属排除范围设 `EXCLUDED`|
|红粗框 `erase_failed` / `layout_no_fit`|前者先补消字，需扩掩码时直查按「修复资产」处理、子代理记 `unresolved`；后者先精简译文或调断行，仍不足再考虑分格或固定字号|
|无标记，`output === 'translated'`|误译杂项设 `EXCLUDED`；合并相邻无框时被吸收邻区设 `PROCESSED` 且 `dst: ''`（仅消字，勿换包）；明显缺字、错行、跨框或多泡合排修正译文或分格|
|无译文、无标记且无条目|先查是否并入邻区；确属漏检应译正文或关键线索时，主代理直查按「修复资产」补录，子代理记 `unresolved` 交主代理定点定位|

- **高风险页**：启用无框文字时青框贴脸、跨分镜、压复杂插图/网点或密集多行页；低字号或明显偏小区结合画面区分正常小字与挤压。
- **必须修复**：漏译正文/线索、误译杂项、黄红框、明显原文错漏/黏连、严重多泡合排、影响阅读的挤压/融色/遮挡、大面积残字、明显误擦、网点或透明边缘破损。
- **直接放行**：不影响语义与辨读的孤立单字/拟声小泡漏检、轻微碰边、角度与深浅偏差、细小网点瑕疵及主观字号偏好，不为此定位、补录、试排或改包。

### 3. 子代理收拢与免复验

仅 `subagents` 执行。收齐全部批派发回执 `results` 后，仅收集 `status === 'completed'` 项的 `${work_dir}/qa-result.json` 调用 `image.mergeQa('work/image/qa-plan.json', resultFiles)`（异常结束项先按表补派，不将未产出文件的路径传入 `mergeQa`）：

- **免二次看图**：全部项 `status === 'completed'` 且 `merged.complete === true` 时，免二次看首轮对照图；纯文本核对跨分片称谓与术语无冲突后，直接按 `itemUpdates`、`repairsByAsset` 与各条 `postTranslations` 进入「合批提交」。
- **局部介入**：仅遇下表情况时针对受影响分片或页面处理：

|特殊情况|处理方式|
|---|---|
|存在异常结束项（`failed`/`turn_limit`/`stopped`）或 `missingPages` 非空|仅将失败分片重新组为 `prompts` 补派 `subagent`；局部缺页复用 `planQa` 分流补查，不重做已完成分片|
|`itemConflicts`/`issues`/`unresolved` 非空，或跨分片称谓/术语冲突|仅处理争议条目；需画多边形、补录漏检或重划格界的页面由主代理按「修复资产」定点处理；确需看图仲裁时仍只看整页对照图|
|改包接口报错|仅对报错页重新处理|
|通道不支持图像或用户停止|停止看图 QA 并如实报告|

## 合批提交

按顺序执行（跳过无变更步），每次写入后重读最新快照：

1. **提交条目**：合批 `items.updates`（仅在译文纠正轻微识字误差或剥离黏连广告时无需换包）。
2. **替换资产**：仅需改分格、几何、消字、版式属性或包内原文时，修完同资产全部问题后按 `project-operation` 单独提交 `files.replaces`（`inheritance_mode: 'inherit'`，不与条目混批）。
3. **核对继承并补译**：核对回执 `preserved`/`inherited`/`contested`，复核争议与原文变化，按方案（含 `postTranslations`）补译切换/拆分/补录后的待译条目（新无框同步定取舍）再提交 `items.updates`。

## 修复资产

仅主代理执行。同资产依次改分格、掩码与属性；每次用新输出目录、预览 PNG 与归档路径，成功更新 `preparedDir`，失败保留上次目录。最后一步为 `repartitionAndPack` 或 `editRegions` 直接用返回的 `package`，仅切换版式或改属性后调 `image.pack(preparedDir, archivePath)`；只提交最终归档并回到「合批提交」。

- **切换或重划格界**：
  - 多泡挤在一侧先试 `splitBubble(preparedDir, { pageId, regionId })`，合回用 `mergeBubble`（整泡或子格编号均可；返回 `prepared` 即就地生效）。
  - 返回 `repartition_required` 或格界错时，用同次 `scanDir` 调 `inspectGroup(scanDir, { pageId, group }, previewPath)`（不占 GPU 租约），按阅读顺序构造 `parts`（`{ textBoxIds, translate?: true, message? }`，每格至少一框、每 `textBoxId` 恰现一次、注音随正文分配，新/重组子格须填非空 `message`）并调 `repartitionAndPack(scanDir, { pageId, group, parts }, preparedDir, outDir, archivePath)`；缺同次 `scanDir` 时禁止用新扫描编号修改旧包，按[维护与迁移指南](references/migration.md)处理。
- **消字、掩码与补录**（无需 `scanDir`）：仅确需画多边形掩码或补录漏检时调 `inspectPage(preparedDirOrSource, { pageId, regionIds? }, previewPath)`（**仅用于画多边形，不用于读字**；兼容 `preparedDir` 与 `sources/<asset>`，不占 GPU 租约），结合绿线（排版）、洋红线（消字）与 `regions[].boxNorm` 填 `0~1000` 归一化多边形顶点（至少 3 点，如 `[[[4,710],[240,710],[220,965],[4,965]]]`），汇总同资产编辑一次调 `editRegions(preparedDir, edits, outDir, archivePath)`：

|操作|`edits` 元素|
|---|---|
|补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点失真试 `'contour'`（整泡展开至子格）|
|调掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区，`mode` 优先 `'add'`（另 `'remove'`/`'replace'`），可附 `erase`，`target` 默认 `'both'`（仅补擦 `'erase'`，仅调排版 `'layout'` 且不传 `erase`）|
|补录|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'`/`'unframed'`，`direction` 取 `'vertical-rl'`/`'horizontal-tb'`，`message` 非空，按需附 `erase`/`textColor`/`angle`，新编号见 `created`|

- **版式属性**（传 `preparedDir` 与含 `pageId`/`regionId` 的更新数组）：
  - **字号**：先按前文调断行或精简译文，可先在定点复核传 `fontSizes`（整数 `>= 4`，`null` 恢复自动）试排，再调 `setFontSizes` 固化。
  - **倾角 / 字色**：仅明显误倾时调 `setAngles`（顺时针 `(-180, 180]`，`0`/`null` 归正）；仅误取描边、融色或双态失真时调 `setTextColors`（`[r, g, b]`）。

## 验收与看图上限

常规自动 QA 上限 **1 轮整册 + 最多 1 次定点复核，严禁第 3 轮看图循环**。

|首轮后改动|验收动作|
|---|---|
|无改动|直接整册出图并核对最终报告|
|仅改条目，未启用高风险无框|先整册出图；无失败且无异常挤压小字直接交付，否则仅复核异常页，修正后重出整册|
|改包或启用高风险无框|复核改包页与高风险页并集，修正后整册出图|

- 定点复核后难修的个别区域设 `EXCLUDED` 留原图并记因；凡有修正须先「合批提交」再重取写回快照与整册成图；用户指定精修仅做指定页选页 QA。
- 交付前核对：成果来自最新快照的整册最终交付（非选页预览），单双语文件与来源页一一对应；核对最终 `report.json` 页数、`summary` 及各 `reason`（失败回退勿报成功）；中断按 `project-operation` 补齐，无法补齐说明未交付范围且失败残留不作终稿。

# 交付说明

按 `project-operation` 汇总 `output_path`（单语）与 `bilingual_output_path`（左右对照），保留相对路径；报告、识字图集与 QA 产物留工作区，汇报说明以下四项：

- **交付概览**：两交付目录、总页数与最终 `report.json` 统计（已译含仅消字、仅消字、原图保留、失败数、低字号数）。
- **异常与放行**：按页列出未译、消字失败、排版失败与止损留原图的 `regionId` 及原因，简述放行瑕疵。
- **处理覆盖**：阅读方向/双页、识字是否回退或留未决、QA 覆盖统计（总页数、直查或子代理分片、补查/仲裁与定点复核页数）、启用/排除条数与具体修复；未看图说明原因与影响。
- **精修提示**：提醒用户手调掩码、字色、角度、字号或补录小字耗时较长且收益不确定，如需精修请指定页面或问题。
