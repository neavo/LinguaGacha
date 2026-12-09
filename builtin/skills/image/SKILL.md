---
name: image
description: 翻译、审校、分析、修改图片文件（含 .image 文件）前必须加载
---

本技能提供图片与漫画资产的端到端处理方法。技能包自包含模型下载、本地推理、消字准备与成图脚本；应用提供工程快照、共享模型目录与资源租约、`@lg/image` 包契约校验和 Chromium 绘字。维护已有 `.image` 资产或迁移旧包时，按需读取 [旧包维护与迁移](references/migration.md)。

阶段例外：导入、翻译与纯文本审校阶段跳过 `translation` 的「可见文本补漏」，暂不启用 `unframed` 条目；无框文字的语义取舍与视觉复核统一在「写回与验证」的 QA 阶段结合画面完成。

# 执行铁律

1. **严禁提前看图**：QA 之前严禁打开任何原图或诊断图，所有依赖画面的判断统一在 QA 阶段一次完成。
2. **严禁切片放大**：放大不会恢复缺失细节，反而丢失分镜与语境，严禁脚本切片或局部缩放，全程保持整页视图。
3. **开场声明**：加载本技能后提醒用户「使用 Gemini 等视觉能力较强的模型以获得更佳效果」。

# 来源调查

按 `project-operation` 调查来源，确认候选图片的归属与格式边界：

- **归属优先**：游戏目录内的图片先由引擎技能裁定，不得擅自拆离；确认属于独立图片或漫画时，按本技能处理。
- **封装粒度**：同一批次的独立图片整批封装为一个 `.image` 资产（单图批次同样单独封装）。
- **支持格式**：静态光栅图片（`PNG`、`JPEG`、`WebP`、`BMP`、`AVIF` 与单帧 `GIF`），交付默认保持原格式，未改动页原字节直通。
- **透明图像**：支持全透明底、半透明纯色底及含透明边缘的图片，交付保留透明通道（`GIF` 为二值透明），QA 对照图以棋盘格衬底显示。

# 导入准备

## 环境与设备

常规入口统一从 `read_skill` 返回的 `base_url` 动态导入 `scripts/image.mjs`：

```js
const image = await import(new URL('scripts/image.mjs', base_url).href);
console.log(JSON.stringify({ missing: image.missing_models() }));
```

- `image.missing_models()` 返回缺失的资源标识数组；存在缺口时，先告知用户「首次使用需要下载约 300 MB 的依赖与模型，后续重复使用」。
- 按固定版本清单安装共享依赖，再调用 `image.prepare_models()` 在共享 `models` 租约内下载并校验模型：

```js
import { npm } from '@lg/npm';
import { uv } from '@lg/uv';

const image = await import(new URL('scripts/image.mjs', base_url).href);
await npm.run(['install', '--save-exact', ...image.NPM_DEPENDENCIES]);
await uv.run(['add', ...image.PIP_DEPENDENCIES]);
await image.prepare_models();
```

依赖或模型准备失败时，检查缺口并如实报告实际错误。

### 设备降级策略

默认使用 GPU，技能脚本内部自行申请共享 `gpu` 租约（同一资源不可重入，调用方不要重复申请）：

- **租约排队**：多个工程并发使用 GPU 时会排队等待共享租约，期间可能较久无输出。排队等待或超时不属于脚本卡死，也不属于 `DeviceFailure`，不得因此切到 CPU。
- **故障降级**：仅真实捕获 `image.DeviceFailure` 时，告知用户切换至 CPU，改用 CPU 重试失败步骤，且本次任务后续统一使用 CPU（其他异常原样抛出）：

|入口|CPU 参数写法|说明|
|---|---|---|
| `scan` | `image.scan(sources, scanDir, 'cpu')` | 第 3 参数传 `'cpu'` |
| `prepareAndPack` | `image.prepareAndPack(scanDir, selected, prepDir, archivePath, { device: 'cpu' })` | 末参数传 `{ device: 'cpu' }` |
| `editRegions` | `image.editRegions(prepDir, edits, outDir, archivePath, { device: 'cpu' })` | 末参数传 `{ device: 'cpu' }` |
| `repartitionAndPack` | `image.repartitionAndPack(scanDir, correction, prepDir, outDir, archivePath, { device: 'cpu' })` | 末参数传 `{ device: 'cpu' }` |

## 扫描与封包

1. **执行扫描**：整批 `sources` 传入 `image.scan`；每项提供 `path` 与 `relativePath`（以 `/` 分隔并保留原文件名及扩展名）。
2. **全选并封包**：收集全部已识别区域组成 `selected`，调用 `image.prepareAndPack` 一步封装为 `.image` 包，返回 `directory` 与 `package`（仅 `bubble` 预生成消字补丁，`unframed` 留待 QA 启用时由 `editRegions` 批量补消字）。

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

保留扫描目录与最新准备目录至 QA 完成，供后续局部修复复用。封包后按 `project-operation` 提交新增，更新工程已有来源时沿用「更新文件」。

# 原稿与条目

## 条目状态与映射

工程仅导入当前版式的区域条目（未选中的备用版式留在资产包内，无需手动互斥管理）；包内 `items.json` 的 0 基下标即为工程条目的 `row_number`：

|文字类别|初始状态|说明|
|---|---|---|
|有框文字（`bubble`）|`NONE`|直接待译，入库预生成消字补丁|
|无框文字（`unframed`）|`EXCLUDED`|暂置待视觉裁决并延后消字，QA 确认属正文后补译并补消字|

## 内容取舍

是否翻译取决于文字是否承担**故事或作品本身的信息功能**，而不取决于字数或句式完整度：

**应当翻译**：
- 角色对白、独白与心声
- 气泡框内（有明确边框或独立白底）的拟声词与音效词
- 分镜内的旁白、时间地点说明、吐槽与搞笑警示框
- 章节标题，以及独立整页／卷首专用的人物简介与梗概
- 推动剧情、笑点或理解场景所必需的招牌、屏幕、纸条与海报
- 任务明确要求翻译的封面、UI 贴图或透明底主体文字

**应当排除（`EXCLUDED`）**：
- 分镜框外的杂志与出版杂项：栏眉作品名、页边栏人物简介条、页边编者导语、各类周边／单行本／影视广告、社媒引导、下期预告、版权与虚构免责声明
- 无框手绘拟声词、拟态词与氛围艺术字
- 背景杂乱细字、页码、水印、扫图标记、孤立注音假名残片与不可还原的 OCR 乱码

两阶段分工：

- **文本阶段（翻译与纯文本审校）**：只做确定减法，不盲捞无框。
  - 暂不启用 `unframed` 条目（其混杂大量手绘拟声与版面杂项，留待 QA 看图裁决，**绝不代表无框文字无需翻译**）。
  - 对 `NONE` 气泡，仅排除凭原文可 100% 确认的广告、页码与 OCR 乱码；完整句子、警示语和气泡内拟声词一律先译。
- **视觉 QA 阶段**：逐页对照「未译无框原文清单」与整页双拼图做双向裁决。
  - 已译但属排除类别的区域改回 `EXCLUDED`。
  - 分镜内的无框旁白、心声、吐槽、标题、地点标注与剧情短句均属核心正文，核实位置后一律启用补译并用 `editRegions` 补消字，**不得以「无框」或「未预消字」为由笼统跳过**。
  - 凭画面位置剔除页边栏人物简介、广告与纯拟声词，不得脱离画面仅按字数启用；仅确认属排除类别或不影响理解的装饰字保留原图。

## 文本与排版规则

- **无框文字**：默认按各 OCR 分组的外接区域自动换行排版（避让相邻区域）；启用或修正范围时通过 `editRegions` 按需补消字与调整掩码。
- **换行与空格**：
  - 译文默认不手插换行，由排版引擎自动折行；仅标题、宣传框等需固定分行时显式使用 `\n`（单 `\n` 紧邻换列并保持上缘对齐，空行 `\n\n` 插入空白列并拆分文本组）。
  - 译文保留显式空格；不要用空格代替标点或换行。纯空白译文视为空译文，成图时仅消字不写字。
- **标点与竖排符号**：
  - 句中按目标语言自然使用标点；原文句末无句号或逗号时，译文句末也不得自行添加。
  - 竖排连续问叹号自动纵中横（每组最多 3 个占一格），译文正常书写即可。
- **连体气泡**：依照阅读流向通读上下文，保证语意连贯。

## 脚本边界与维护

- 技能内计算脚本自包含于本包 `scripts/`；自定义覆盖 `image` 技能时，须一并保留同包的 `.mjs` 与 `.py` 脚本。
- 维护工程中已有 `.image` 资产（修改原文、调整版式或字号、修改掩码或补录漏检、重置对话或换机后继续 QA）及迁移缺少 `patch.mask` 的旧包时，先读取 [旧包维护与迁移](references/migration.md)。

# 写回与验证

## 写回成图

提交变更后，在同一次 `workspace_run` 中调用 `generateFiles()` 取得整册写回快照，再处理 `writeback.files` 中的 `.image` 资产。

`image.render(options)` 参数：

|字段|必填|说明|
|---|---|---|
|`asset_path`|是|工程中以 `.image` 结尾的资产路径|
|`source`|是|原稿投影目录，通常为 `sources/<asset_path>`|
|`input`|是|`generateFiles` 生成的整册写回文件 `items.json`|
|`output`|是|本次成图输出目录（须尚未存在）|
|`pageIds`|否|目标页面 `pageId` 数组；指定时仅出指定页，省略时生成整册|
|`fontSizes`|否|字号临时覆盖项 `[{ pageId, regionId, fontSize }]`|

- **整册出图**：首次集中 QA 省略 `pageIds`；最终交付时若当前快照尚无通过 QA 的整册产物，再执行一次整册出图。
- **选页复核**：局部修复或试排时输出到独立预览目录并传入受影响的 `pageIds`，避免重复生成整册。

```js
import path from 'node:path';
import { generateFiles } from '@lg/project';

const image = await import(new URL('scripts/image.mjs', base_url).href);
const generated = await generateFiles();

// 首次 QA / 最终交付：生成整册
for (const asset of generated.writeback?.files ?? []) {
  if (!/\.image$/iu.test(asset)) continue;
  await image.render({
    asset_path: asset,
    source: path.join('sources', asset),
    input: path.join(generated.writeback.input_path, asset, 'items.json'),
    output: path.join(path.dirname(generated.output_path), 'image', asset),
  });
}

// 局部修复后复核：仅生成受影响页
const preview = await image.render({
  asset_path: asset,
  source: path.join('sources', asset),
  input: path.join(generated.writeback.input_path, asset, 'items.json'),
  output: path.join(path.dirname(generated.output_path), 'image-preview', asset),
  pageIds: affectedPageIds,
});
```

成图后返回 `{ output_path, bilingual_output_path, qa_path, report }`，分别对应单语译图、无标记原分辨率左原右译双拼图、QA 复核图与 `report.json`（路径为 `report.path`）。`files[].entries[]` 每项包含 `regionId`、`row`（对应工程条目 `row_number`）、`kind`（`bubble`／`unframed`）、`output`（`translated`／`original`），以及成功项的 `fontSize`（原图像素）和失败项的 `reason`。

## QA 集中视觉复核

按 `report.json` 的 `files` **每组不超过 5 页**逐组核验并落盘进度（严禁超组堆图，调用 `emitImage` 不得调低 `maxEdge` 以免糊掉细字）：

1. **筛查报告与建立映射**：用 `row` 对齐工程快照中的 `item_id`、`src`、`dst` 与 `status`，并列出三类必查清单：
   - 带 `reason` 的失败项。
   - `fontSize` 异常偏小项（明显低于同页中位字号或 `<= 12`），看图时区分正常小字注释与受窄框挤压需调整译文或断行的区域。
   - 未译无框项（`kind === "unframed"` 且 `output === "original"`）的 `row`、`regionId` 与 `src` 原文，防漏看分镜内无框正文。
2. **整页对照核验**：打开 `qa_path` 对应的整页左原右译双拼图，依次审查：
   - **翻译范围（优先）**：右图属排除类别的一律改回 `EXCLUDED`（无红黄框也须排除）；对照未译无框清单，左图属分镜内正文、旁白、心声、标题或说明的一律记录待启用（多页可汇总一次 `editRegions` 补消字并补译）。
   - **标记框、排版与分格**：核对黄框（待译）、红框（消字或排版失败）、异常字号、错行、跨框线与多气泡合排。
   - **消字与 OCR**：核对残字、网点破损、涂抹、透明边缘及 OCR 错漏黏连。
3. **当场修复与记录**：对照「质控速查」提交修正或走异常修复分支并选页复核；本组通过后写入 `work/image/qa-progress.json`（如 `{ "checked": 20 }`）。
4. **续检与终稿**：中断恢复从未检组继续；全部通过且最新快照已有整册产物时进入交付，有局部修复的须在提交全部变更后重新整册出图。

## 质控速查

|观察到的图面现象|判定原因|处理动作|
|---|---|---|
|已译区域属排除类别|非目标区域被误译或误擦除|条目设为 `EXCLUDED` 恢复原图|
|应译无框正文或线索未译|入库暂置 `EXCLUDED` 待裁决且未预消字|设为 `NONE` 补译，并用 `editRegions`（`erase: "auto"`）补消字|
|黄框标出且图上仍为原文|条目处于待译状态|应译补译，不应译设为 `EXCLUDED`|
|红框保留原图且提示 `layout_no_fit`|排版放不下|调整断行、精简译文或试排字号；复杂连体气泡转分格|
|字号偏大／偏小，或断行错顶异常|自动排版与气泡形状不匹配|按「字号、排版与字色微调」调整断行、译文或固定字号|
|译文字色与原图明显冲突|强光晕或复杂底干扰取色|常规区域已自动取色，仅明显失真时按「字号、排版与字色微调」修正 `textColor`|
|超大气泡截断、残边残字、无框误吞插图或 `erase_failed`|掩码残缺、外扩不足或背景复杂|按「区域掩码、补消字与漏检补录」调用 `inspectPage` + `editRegions`|
|画面有应译正文但整页无对应条目|OCR 与分割漏检|按「区域掩码、补消字与漏检补录」调用 `inspectPage` + `editRegions`（`create`）并补译|
|多气泡或跨分镜合排|区域未分格排版|按「已知格界的气泡拆合」或「重新划分格界与封包」拆格补译|
|OCR 原文明显错漏或跨界黏连|OCR 识别偏差|修正条目原文与译文；广告黏连正文时保留正文或按需拆分／排除|

## 异常修复分支

### 1. 已知格界的气泡拆合

**原则：以拆为主**。画面有多个明显气泡而文字堆在其中一侧时，一律执行拆分：

- 在准备目录（或解包目录）调用 `image.splitBubble(preparedDir, { pageId, regionId })`（极少合回整泡时用 `image.mergeBubble`）；`regionId` 传整泡或任一子格均可定位同组。
- 返回 `{ status: "prepared" }`：调用 `image.pack(preparedDir, 'work/image/book.image')` 重封包，按 `project-operation` 的 `files.replaces` 提交替换（自动按物理区域继承译文），补齐新出现的 `NONE` 条目并选页复核。
- 返回 `{ status: "repartition_required" }`：无预置对应关系，转入「重新划分格界与封包」。

### 2. 重新划分格界与封包

收到 `repartition_required`、原有分格切分错误、或需要合回但无预置整泡时执行：

1. 调用 `image.inspectGroup(scanDir, { pageId, group }, previewPath)` 生成整页编号图，从返回的 `lines` 读取 OCR 框编号。
2. 按阅读顺序将每个 OCR 框恰好编入一组（合回整泡则全部放入同一组），调用 `image.repartitionAndPack` 一步封包：

```js
const result = await image.repartitionAndPack(
  scanDir,
  {
    pageId,
    group,
    parts: [
      { textBoxIds: firstBoxIds, translate: true },
      { textBoxIds: secondBoxIds, translate: true },
    ],
  },
  preparedDir,
  'work/image/repartitioned',
  'work/image/repartitioned.image',
  { device },
);
```

3. 按 `files.replaces` 提交替换并补译，选页成图复核，继续保留 `scanDir` 与最新准备目录至 QA 完成。

### 3. 区域掩码、补消字与漏检补录

基于既有准备目录（不依赖 `scanDir`），支持多页一次合批编辑并封包：

|修复场景|核心参数|说明|
|---|---|---|
|启用无框或补消字|`{ pageId, regionId, erase: "auto" \| "contour" }`|常规用 `"auto"`；复杂网点或涂抹降级 `"contour"` 环带填补（传入整泡 ID 时自动展开到全部子格）|
|增量扩／裁／换掩码|`{ pageId, regionId, mode, target?, polygons, erase? }`|`mode` 优先 `"add"` 保住好边（另有 `"remove"`／`"replace"`）；`target` 默认 `"both"`，仅扫残边传 `"erase"`，仅收紧排版传 `"layout"`；须传物理区域 ID（整泡传子格 ID）|
|补录漏检区域|`{ pageId, create: { kind, direction, message, polygons, erase? } }`|`kind` 取 `"bubble" \| "unframed"`，`direction` 取 `"vertical-rl" \| "horizontal-tb"`；仅此分支向 `items.json` 新增条目，新编号见返回结果 `created`|

操作要点：
- **先定位再画点**：纯补消字无需出图；需画多边形（`0~1000` 归一化顶点，4 点即矩形）时，先调用 `image.inspectPage` 输出整页刻度轮廓图（绿=排版、洋红=消字），返回的 `regions[].boxNorm` 给出各物理区域归一化外接框 `[x1, y1, x2, y2]`，可结合刻度直接微调报点。
- **提交与续接**：调用 `image.editRegions` 一次封包，按 `files.replaces` 替换资产并选页复核；新增或启用条目在替换后同步补译，后续维护改用返回的最新 `directory`。

```js
// 1. 仅在需要画多边形定位时，输出整页刻度轮廓图（纯补消字可跳过）
const ref = await image.inspectPage(
  preparedDir,
  { pageId, regionIds: ['r0004'] },
  'work/image/inspect-page.png',
);

// 2. 合批提交编辑并封包
const edited = await image.editRegions(
  preparedDir,
  [
    { pageId, regionId: 'r0008', erase: 'auto' }, // 启用无框补消字
    {
      pageId,
      regionId: 'r0004',
      mode: 'add',
      target: 'both',
      polygons: [[[4, 710], [240, 710], [220, 965], [4, 965]]],
    }, // 补齐被截断的超大气泡底端，保留右侧原轮廓
    {
      pageId,
      regionId: 'r0003',
      mode: 'add',
      target: 'erase',
      polygons: [[[30, 560], [950, 560], [950, 610], [30, 610]]],
    }, // 仅补擦残余边框线，不动居中排版区
  ],
  'work/image/edited',
  'work/image/edited.image',
  { device },
);
```

### 4. 字号、排版与字色微调

- **排版与字号**：先调整显式换行或精简译文并选页复核；仍需固定字号时，以 `report.json` 的 `fontSize` 为基准，在 `image.render` 中传入 `pageIds` 与 `fontSizes`（原图像素整数 `>= 4`，`null` 恢复自动）批量试排，满意后用 `image.setFontSizes` 固化到准备目录。
- **字色修正**：准备阶段已自动同步原文文字颜色，仅在强光晕误取描边色或双态按钮图等明显失真场景下，用 `image.setTextColors` 指定 RGB 整数三元组（`[r, g, b]`）修正。
- 固化修改后重封包，按 `files.replaces` 替换资产并选页复核：

```js
image.setFontSizes(preparedDir, [{ pageId, regionId, fontSize: 18 }]);
image.setTextColors(preparedDir, [{ pageId, regionId, textColor: [255, 162, 0] }]);
await image.pack(preparedDir, 'work/image/book.image');
```

# 交付说明

- **目录布局**：单语目录放译文版（`output_path`），双语目录放双语双拼图（`bilingual_output_path`），各自保留资产相对路径；QA 复核图（`qa_path`）与 `report.json` 不写入交付目录。
- **整册交付**：交付成果须来自省略 `pageIds` 的整册出图；当前最新快照已有通过 QA 的整册产物时直接复用，期间有局部修复的须在提交全部变更后重新整册出图。
- **汇报要点**：
  - 译文版与双语版输出目录路径、总页数与区域统计（取自整册 `report.json`）
  - 按页列出未翻译、消字失败或写字失败的区域编号与报告原因
  - QA 视觉复核覆盖范围、翻译范围调整（启用与排除条数）及修复项；若因环境受限未查看成图，如实说明
