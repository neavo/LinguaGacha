---
name: image
description: 翻译、审校、分析、修改独立图片、漫画、用户指定图片或 .image 资产前必须加载
---

本技能提供独立图片与漫画资产的端到端处理方法。技能包自包含模型下载、本地推理、消字准备与成图脚本（自定义覆盖本技能时须一并保留同包 `.mjs` 与 `.py` 脚本）；应用提供工程快照、共享模型目录与资源租约、`@lg/image` 包契约校验和 Chromium 绘字。维护工程中已有 `.image` 资产或迁移旧包时，按需读取 [旧包维护与迁移](references/migration.md)。

阶段例外：导入、翻译与纯文本审校阶段跳过 `translation` 的「可见文本补漏」，暂不启用 `unframed` 条目；无框文字的语义取舍与视觉复核统一在「写回与验证」的 QA 阶段结合画面完成。

全局约束：

- **开场提醒**：加载本技能后提醒用户「使用 Gemini 等视觉能力较强的模型以获得更佳效果」。
- **QA 前不看图**：QA 之前严禁打开任何原图或中间图，所有依赖画面的判断统一留在 QA 阶段一次完成。
- **全程整页视图**：放大不会恢复缺失细节，反而丢失分镜与语境；严禁脚本切片或局部缩放。

# 来源调查

按 `project-operation` 调查来源，确认适用范围与格式边界：

- **适用范围**：处理独立图片、扫描漫画、已有 `.image` 资产，以及用户按 `project-operation` 明确指定的游戏图片（不扫描游戏其余图片）。
- **封装粒度**：同一批次目标图片整批封装为一个 `.image` 资产（单图批次同样单独封装）。
- **支持格式**：静态光栅图片（`PNG`、`JPEG`、`WebP`、`BMP`、`AVIF` 与单帧 `GIF`）；交付默认保持原格式，未改动页原字节直通。
- **透明图像**：支持全透明底、半透明纯色底及含透明边缘的图片，交付保留透明通道（`GIF` 为二值透明），QA 对照图以棋盘格衬底显示。

# 导入准备

## 环境与设备

常规入口统一从 `read_skill` 返回的 `base_url` 动态导入 `scripts/image.mjs`。任何阶段首次使用推理前，先在独立调用中核对依赖与模型缺口：

```js
import { npm } from '@lg/npm';
import { uv } from '@lg/uv';

const image = await import(new URL('scripts/image.mjs', base_url).href);
console.log({
  missingNpm: npm.missing(image.NPM_DEPENDENCIES),
  missingPip: uv.missing(image.PIP_DEPENDENCIES),
  missingModels: image.missing_models(),
});
```

1. **跳过或告知**：三项均为空时直接进入后续步骤；存在缺口时先告知用户（含模型缺口说明「首次使用需要下载约 300 MB 的依赖与模型，后续重复使用」；仅依赖缺口说明将按清单更新共享依赖）。
2. **按缺口补齐**：在独立调用中仅补齐存在缺口的项（忽略 npm 拦截 `onnxruntime-node` 安装脚本的警告，不要批准；准备失败时如实报告实际错误）：
   - npm：`await npm.run(['install', '--save-exact', ...missingNpm])`
   - Python：`await uv.run(['add', ...missingPip])`
   - 模型：`await image.prepare_models()`
3. **跨调用生效**：安装或升级依赖后，在**下一次** `workspace_run` 调用中再运行推理脚本。

- **设备与降级**：默认使用 GPU，技能脚本内部管理共享 `gpu` 租约（同一资源不可重入，调用方不要重复申请）：
  - 多工程并发使用 GPU 时会排队等待租约，期间可能较久无输出；排队等待或超时不属于脚本卡死或 `DeviceFailure`，不得因此切到 CPU。
  - 仅真实捕获 `image.DeviceFailure` 时，告知用户切换至 CPU，改用 CPU 重试失败步骤，且本次任务后续统一使用 CPU（其他异常原样抛出）：
    - `scan` 第 3 参数传 `'cpu'`：`image.scan(sources, scanDir, 'cpu')`
    - `prepareAndPack`、`editRegions`、`repartitionAndPack` 末参数传 `{ device: 'cpu' }`

## 扫描与封包

将所有待导入批次放在**同一次 `workspace_run` 脚本**中顺序执行 `scan` 与全选 `prepareAndPack`：

1. **整批扫描**：每批 `sources` 每项提供 `path` 与 `relativePath`（以 `/` 分隔并保留原文件名与扩展名），直接整批传入 `image.scan`。
2. **全选封包**：收集全部已识别区域组成 `selected`，调用 `image.prepareAndPack` 一步生成全部区域（含 `bubble` 与 `unframed`）的消字补丁并封装为 `.image` 包，返回 `directory` 与 `package`。

```js
import { writeFile } from 'node:fs/promises';

const image = await import(new URL('scripts/image.mjs', base_url).href);
const scan = await image.scan(sources, 'work/image/scan');
await writeFile('work/image/scan-result.json', JSON.stringify(scan), 'utf8');

const selected = scan.pages.flatMap(({ pageId, records }) =>
  records.map(({ regionId }) => ({ pageId, regionId })),
);
const packed = await image.prepareAndPack(
  scan.directory,
  selected,
  'work/image/book',
  'work/image/book.image',
);
console.log(packed);
```

保留扫描目录与最新准备目录至 QA 完成，供异常修复分支复用。封包后按 `project-operation` 识别并提交新增；更新已有资产时沿用「更新文件」。

# 原稿与条目

## 条目状态与映射

工程仅导入当前版式的区域条目（备用版式留在资产包内，无需手动互斥管理）；包内 `items.json` 的 0 基下标即为工程条目的 `row_number`：

|文字类别|初始状态|说明|
|---|---|---|
|有框文字（`bubble`）|`NONE`|直接进入批量翻译，已预生成消字补丁|
|无框文字（`unframed`）|`EXCLUDED`|已预生成消字补丁但暂置待视觉裁决；未启用时保留原图，QA 确认属正文后直接填译文并启用|

## 内容取舍

是否翻译取决于文字是否承担**作品本身的信息功能**，而不取决于字数或句式完整度：

**应当翻译**：
- 角色对白、独白与心声
- 气泡框内（有明确边框或独立白底）的拟声词与音效词
- 分镜内的旁白、时间地点说明、吐槽与搞笑警示框
- 章节标题，以及独立整页／卷首专用的人物简介与梗概
- 推动剧情、笑点或理解场景所必需的招牌、屏幕、纸条与海报
- 任务明确要求翻译的封面、UI 贴图或透明底主体文字

**应当排除（`EXCLUDED`）**：
- 分镜框外的杂志与出版杂项：栏眉作品名、页边栏人物简介条、页边编者导语、周边／单行本／影视广告、社媒引导、下期预告、版权与虚构免责声明
- 无框手绘拟声词、拟态词与氛围艺术字
- 背景杂乱细字、页码、水印、扫图标记、孤立注音假名残片与不可还原的 OCR 乱码

两阶段分工：

- **文本阶段（翻译与纯文本审校）**：只做确定减法，暂不启用 `unframed` 条目；对 `NONE` 气泡，仅排除凭原文可 100% 确认的广告、页码与 OCR 乱码，其余完整句子、警示语和气泡内拟声词一律先译。
- **视觉 QA 阶段**：逐页对照「未译无框原文清单」与整页双拼图做双向裁决——已译但属排除类别的改回 `EXCLUDED`；分镜内的无框旁白、心声、吐槽、标题、地点标注与剧情短句核实位置后一律直接启用补译，**不得以「无框」为由笼统跳过**，也不得脱离画面仅按字数启用。

## 文本与排版规则

- **无框文字**：默认按 OCR 分组的外接区域自动换行排版（避让相邻区域）；已预生成笔画级消字补丁，仅出现残字、误擦或范围不足时才调整掩码。
- **换行与空格**：
  - 译文默认不手插换行，由排版引擎自动折行；仅标题、宣传框等需固定分行时显式使用 `\n`（单 `\n` 紧邻换列并保持上缘对齐，空行 `\n\n` 插入空白列并拆分文本组）。
  - 译文保留显式空格，不用空格代替标点或换行；纯空白译文视为空译文，成图时仅消字不写字。
- **标点与竖排符号**：
  - 句中按目标语言自然使用标点；原文句末无句号或逗号时，译文句末也不得自行添加。
  - 竖排连续问叹号自动纵中横（每组最多 3 个占一格），译文正常书写即可。
- **连体气泡**：依照阅读流向通读上下文，保证语意连贯。

# 写回与验证

## 写回成图

提交变更后，在同一次 `workspace_run` 中调用 `generateFiles()` 取得整册写回快照，再按阶段调用 `image.render(options)` 处理 `writeback.files` 中的 `.image` 资产：

|字段|必填|说明|
|---|---|---|
|`asset_path`|是|工程中以 `.image` 结尾的资产路径|
|`source`|是|原稿投影目录，通常为 `sources/<asset_path>`|
|`input`|是|`generateFiles` 生成的整册写回文件 `items.json`|
|`output`|是|本次成图输出目录（须尚未存在）|
|`mode`|否|产出模式：`"qa"`（仅 QA 对照图与报告）、`"deliver"`（仅单语译图、双语对照图与报告）、`"all"`（默认，全部产出）|
|`pageIds`|否|目标页面 `pageId` 数组；指定时仅出指定页，省略时生成整册|
|`fontSizes`|否|字号临时覆盖项 `[{ pageId, regionId, fontSize }]`|

按阶段选择 `mode`：

- **集中 QA / 选页复核**：传 `mode: 'qa'`，返回 `{ qa_path, report }`；局部修复后传入受影响的 `pageIds` 输出到独立预览目录。
- **最终整册交付**：全部 QA 通过并提交最终变更后，省略 `pageIds` 并传 `mode: 'deliver'`，返回 `{ output_path, bilingual_output_path, report }`。

```js
import path from 'node:path';
import { generateFiles } from '@lg/project';

const image = await import(new URL('scripts/image.mjs', base_url).href);
const generated = await generateFiles();

// 集中 QA 传 mode: 'qa'；全部 QA 通过后终稿交付改为 mode: 'deliver' 并输出到独立目录
for (const asset of generated.writeback?.files ?? []) {
  if (!/\.image$/iu.test(asset)) continue;
  await image.render({
    asset_path: asset,
    source: path.join('sources', asset),
    input: path.join(generated.writeback.input_path, asset, 'items.json'),
    output: path.resolve('work/image/qa', asset),
    mode: 'qa',
  });
}
```

`report.path` 指向 `report.json`。`files[].entries[]` 每项包含 `regionId`、`row`（对应工程条目 `row_number`）、`kind`（`bubble`／`unframed`）、`output`（`translated`／`original`），以及成功项的 `fontSize`（原图像素）和失败项的 `reason`。

## QA 集中视觉复核

按 `report.json` 的 `files` **每组不超过 10 页** 逐组核验并落盘进度（调用 `ws.emitImage` 不得调低 `maxEdge` 以免糊掉细字，同组多张图用 `await Promise.all(files.map((file) => ws.emitImage(file)))` 并发发送）：

1. **筛查报告与建立映射**：用 `row` 对齐工程快照中的 `item_id`、`src`、`dst` 与 `status`，并列出三类必查清单：
   - 带 `reason` 的失败项。
   - `fontSize` 异常偏小项（明显低于同页中位字号或 `<= 12`），看图时区分正常小字注释与受窄框挤压需调整译文或断行的区域。
   - 未译无框项（`kind === "unframed"` 且 `output === "original"`）的 `row`、`regionId` 与 `src` 原文，防漏看分镜内无框正文。
2. **整页对照核验**：打开 `qa_path` 对应的整页左原右译双拼图，依次审查：
   - **翻译范围（优先）**：对照「内容取舍」与未译无框清单，排除误译杂项并记录待启用补译的分镜内无框正文。
   - **标记框、排版与分格**：核对黄框（待译）、红框（消字或排版失败）、异常字号、错行、跨框线与多气泡合排。
   - **消字与 OCR**：核对残字、网点破损、涂抹、透明边缘及 OCR 错漏黏连。
3. **合批修复与复核**：
   - 无框正文启用、杂项排除、译文与断行调整均为纯条目变更，**无需修改 `.image` 包**，整册核验结束后合并提交一次 `items.updates`，再对受影响页执行一次 `mode: 'qa'` 选页复核。
   - 仅当出现残边残字、掩码不足、漏检、`erase_failed`、拆合气泡或固定字号／角度／字色时才走「异常修复分支」，同样按资产合批一次修改并替换，避免反复换包。
   - 每完成一组或一册复核后更新 `work/image/qa-progress.json`（如 `{ "checked": 20 }`），中断恢复从未检组继续。
4. **终稿出图**：全部资产通过复核并提交最终变更后，按 `mode: 'deliver'` 执行一次整册出图进入交付。

## 质控速查

|观察到的图面现象|判定原因|处理动作|
|---|---|---|
|已译区域属排除类别|非目标区域被误译|条目设为 `EXCLUDED` 恢复原图|
|应译无框正文或线索未译|入库暂置 `EXCLUDED`|直接经 `items.updates` 填译文并设为 `PROCESSED`；仅残字或 `erase_failed` 时走 `editRegions`|
|黄框标出且图上仍为原文|条目处于待译状态|应译补译，不应译设为 `EXCLUDED`|
|红框保留原图且提示 `layout_no_fit`|排版放不下|调整断行、精简译文或试排字号；复杂连体气泡转分格|
|字号偏大／偏小，或断行错顶异常|自动排版与气泡形状不匹配|按「字号、角度与字色微调」调整断行、译文或固定字号|
|译文倾角与斜排物件／气泡明显不符，或误倾斜|自动估角偏差或补录斜字未设角度|仅明显偏差时按「字号、角度与字色微调」用 `setAngles` 归正或纠偏|
|译文字色与原图明显冲突|强光晕或复杂底干扰取色|仅明显失真时按「字号、角度与字色微调」修正 `textColor`|
|超大气泡截断、残边残字、误吞插图或 `erase_failed`|掩码残缺、外扩不足、背景复杂或旧包未预消字|按「区域掩码、补消字与漏检补录」调用 `inspectPage`（按需）+ `editRegions`|
|画面有应译正文但整页无对应条目|OCR 与分割漏检|按「区域掩码、补消字与漏检补录」调用 `inspectPage` + `editRegions`（`create`）并补译|
|多气泡或跨分镜合排|区域未分格排版|按「已知格界的气泡拆合」或「重新划分格界与封包」拆格补译|
|OCR 原文明显错漏或跨界黏连|OCR 识别偏差|修正条目译文或原文；广告黏连正文时保留正文或按需拆分／排除|

## 异常修复分支

### 1. 已知格界的气泡拆合

**原则：以拆为主**。画面有多个明显气泡而文字堆在其中一侧时，一律执行拆分：

- 调用 `image.splitBubble(preparedDir, { pageId, regionId })`（极少合回整泡时用 `image.mergeBubble`）；`regionId` 传整泡或任一子格均可定位同组。
- 返回 `{ status: "prepared" }`：调用 `image.pack(preparedDir, 'work/image/book.image')` 重封包，按 `project-operation` 的 `files.replaces` 提交替换（自动按物理区域继承译文），补齐新出现的 `NONE` 条目并选页复核。
- 返回 `{ status: "repartition_required" }`：无预置对应关系，转入「重新划分格界与封包」。

### 2. 重新划分格界与封包

收到 `repartition_required`、原有分格切分错误、或需合回但无预置整泡时执行：

1. 调用 `image.inspectGroup(scanDir, { pageId, group }, previewPath)` 生成整页编号图，从返回的 `lines` 读取 OCR 框编号。
2. 按阅读顺序将每个 OCR 框恰好编入一组（合回整泡则全部放入同一组），调用 `image.repartitionAndPack(scanDir, { pageId, group, parts: [{ textBoxIds, translate: true }, ...] }, preparedDir, outDir, archivePath, { device })` 一步封包。
3. 按 `files.replaces` 提交替换并补译，以 `mode: 'qa'` 选页复核，继续保留 `scanDir` 与最新准备目录至 QA 完成。

### 3. 区域掩码、补消字与漏检补录

基于既有准备目录（不依赖 `scanDir`），支持多页一次合批编辑并封包：

|修复场景|核心参数|说明|
|---|---|---|
|补消字或更换消字模式|`{ pageId, regionId, erase: "auto" \| "contour" }`|用于旧包 `erase_failed` 或复杂网点涂抹降级 `"contour"` 环带填补（传整泡 ID 自动展开到全部子格）|
|增量扩／裁／换掩码|`{ pageId, regionId, mode, target?, polygons, erase? }`|`mode` 优先 `"add"`（另有 `"remove"`／`"replace"`）；`target` 默认 `"both"`，仅扫残边传 `"erase"`，仅收紧排版传 `"layout"`；须传物理区域 ID（整泡传子格 ID）|
|补录漏检区域|`{ pageId, create: { kind, direction, message, polygons, erase?, textColor?, angle? } }`|`kind` 取 `"bubble" \| "unframed"`，`direction` 取 `"vertical-rl" \| "horizontal-tb"`，明显倾斜的物件／标牌可按需附带顺时针度数 `angle`；仅此分支向 `items.json` 新增条目，新编号见返回结果 `created`|

- **先定位再画点**：纯换消字模式无需出图；需画多边形（`0~1000` 归一化顶点，4 点即矩形）时，先调用 `image.inspectPage(preparedDir, { pageId, regionIds }, previewPath)` 输出整页刻度轮廓图（绿=排版、洋红=消字），结合返回的 `regions[].boxNorm`（`[x1, y1, x2, y2]`）与刻度微调报点。
- **合批提交**：收集本资产全部几何编辑后调用一次 `image.editRegions(preparedDir, edits, outDir, archivePath, { device })` 封包，按 `files.replaces` 替换资产并补译新增条目，以 `mode: 'qa'` 选页复核；后续维护改用返回的最新 `directory`。

```js
const edited = await image.editRegions(
  preparedDir,
  [
    { pageId, regionId: 'r0008', erase: 'contour' },
    {
      pageId,
      regionId: 'r0004',
      mode: 'add',
      target: 'both',
      polygons: [[[4, 710], [240, 710], [220, 965], [4, 965]]],
    },
  ],
  'work/image/edited',
  'work/image/edited.image',
  { device },
);
```

### 4. 字号、角度与字色微调

三项属性均只修改清单元数据，无需重做消字或掩码；固化后调用 `image.pack(preparedDir, archivePath)` 重封包，按 `files.replaces` 替换资产并以 `mode: 'qa'` 选页复核：

- **字号与断行**：先调整显式换行或精简译文并选页复核；仍需固定字号时，以 `report.json` 的 `fontSize` 为基准，在 `image.render` 中传入 `pageIds`、`mode: 'qa'` 与 `fontSizes`（原图像素整数 `>= 4`，`null` 恢复自动）批量试排，满意后用 `image.setFontSizes(preparedDir, [{ pageId, regionId, fontSize }])` 固化。
- **旋转角度**：扫描阶段已自动估算倾角，**不要主动为普通区域猜测或填写角度**；仅在 QA 看到明显误倾或与斜排物件倾角偏差显著时（可先经 `inspectPage` 查看当前 `angle`），用 `image.setAngles(preparedDir, [{ pageId, regionId, angle }])` 修正（顺时针度数，范围 `(-180, 180]`；传 `0` 或 `null` 归正）。
- **字色修正**：准备阶段已自动取色，仅在强光晕误取描边色或双态按钮图等明显失真场景下，用 `image.setTextColors(preparedDir, [{ pageId, regionId, textColor: [r, g, b] }])` 修正。

# 交付说明

- **目录布局**：单语目录放译文版（`output_path`），双语目录放双语双拼图（`bilingual_output_path`），各自保留资产相对路径；`report.json` 与 QA 图不写入交付目录。
- **整册交付**：交付成果须来自最新快照上省略 `pageIds` 的 `mode: 'deliver'`（或 `'all'`）整册出图。
- **汇报要点**：
  - 译文版与双语版输出目录路径、总页数与区域统计（取自整册 `report.json`）
  - 按页列出未翻译、消字失败或写字失败的区域编号与报告原因
  - QA 视觉复核覆盖范围、翻译范围调整（启用与排除条数）及异常修复项；若因环境受限未查看成图，如实说明
