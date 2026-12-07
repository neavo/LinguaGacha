---
name: image
description: 翻译、审校、分析、修改图片文件（含 .image 文件）前必须加载
---

本技能提供图片与漫画资产的端到端处理方法。技能包自包含模型下载、本地推理、消字准备与成图脚本；应用提供工程快照、共享模型目录与资源租约、`@lg/image` 包契约校验和 Chromium 绘字。维护已有 `.image` 资产或迁移旧包时，按需读取 [旧包维护与迁移](references/migration.md)。

# 执行铁律

1. **严禁提前看图**：导入准备与条目翻译全自动运行，严禁打开任何图像，视觉核验统一在 QA 阶段一次完成。
2. **严禁切片放大**：放大不会恢复缺失细节，反而丢失分镜与语境，严禁脚本切片或局部缩放，全程保持整页视图。

# 开场声明

加载技能后提醒用户「使用 Gemini 等视觉能力较强的模型以获得更佳效果」。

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
|`scan`|`image.scan(sources, scanDir, 'cpu')`|第 3 参数传 `'cpu'`|
|`prepareAndPack`|`image.prepareAndPack(scanDir, selected, prepDir, archivePath, { device: 'cpu' })`|末参数传 `{ device: 'cpu' }`|
|`prepareAndPack`（补做消字）|`image.prepareAndPack(scanDir, targets, outDir, archivePath, { update: prepDir, device: 'cpu' })`|末参数同时传 `update` 与 `device`|
|`repartitionAndPack`|`image.repartitionAndPack(scanDir, correction, prepDir, outDir, archivePath, { device: 'cpu' })`|末参数传 `{ device: 'cpu' }`|

## 扫描与封包

导入准备是一次性全自动批处理，不介入人工看图：

1. **执行扫描**：整批 `sources` 传入 `image.scan`；每项提供 `path` 与 `relativePath`（以 `/` 分隔并保留原文件名及扩展名）。
2. **全选区域**：直接收集全部已识别区域组成 `selected`，不查看诊断图。
3. **准备并封包**：调用 `image.prepareAndPack` 一步生成消字补丁、排版掩码并封装为 `.image` 包，返回准备目录 `directory` 与资产包路径 `package`。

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

## 条目初始状态

导入完成后，工程仅包含当前版式的区域条目，按类别设置初始状态：

|文字类别|默认状态|说明|
|---|---|---|
|有框文字（气泡内）|`NONE`|默认待翻译|
|无框文字（`unframed`）|`EXCLUDED`|默认不翻译，满足特定条件方可启用|

- **零看图翻译**：条目翻译纯按提取文本执行，不查阅原图；图文对照统一后置到 QA 阶段。
- **单套版式保证**：工程仅导入当前版式条目，未选中的备用版式留在资产包内，无需手动互斥管理。

## 气泡与文本规则

- **无框文字**：默认按各 OCR 分组的外接矩形排版并自动换行（避让相邻区域）；消字仍按原扫描范围处理，不随外框扩大。
- **换行与空格**：
  - 译文默认不手插换行，由排版引擎自动软换行与均衡分列。
  - 仅在需要固定分行时显式换行：单 `\n` 强制紧邻换列（同组保持上缘对齐），空行 `\n\n` 插入空白列并拆分为两组文本。
  - 译文保留显式空格；纯空白译文视为空译文，成图时仅消字不写字。
- **竖排问叹号**：连续问叹号自动使用纵中横（每组最多合并 3 个符号占一格），译文正常书写即可。
- **句末标点**：原文句末无句号或逗号时译文也应如此，不得自行添加。
- **连体气泡**：依照阅读流向通读上下文，保证语意连贯。

## 脚本边界与维护

- 技能内计算脚本自包含于本包 `scripts/`；自定义覆盖 `image` 技能时，须一并保留同包的 `.mjs` 与 `.py` 脚本。`@lg/image` 仅提供包契约校验、格式工具和宿主绘字。
- 维护工程中已有 `.image` 资产（修改原文、调整版式或字号、重建无框外框、重置对话或换机后继续 QA）及迁移缺少 `patch.mask` 的旧包时，先读取 [旧包维护与迁移](references/migration.md)。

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
- **选页复核**：局部修复或试排时传入受影响的 `pageIds`，避免重复生成整册。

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

成图后返回 `{ output_path, bilingual_output_path, qa_path, report }`，分别对应单语译图、无标记原分辨率左原右译双拼图、QA 复核图与 `report.json`（路径为 `report.path`）；成功绘字的区域在 `files[].entries[].fontSize` 记录实际字号（原图像素）。

## QA 集中视觉复核

**这是全流程唯一允许看图的阶段**。按 `report.json`（`report.path`）的 `files` 数组每 10 页分组（末组不足 10 页合入），逐组核验并落盘进度：

1. **按组筛查报告**：读取 `report.json` 中本组各页数据，列出两类重点区域供看图核对：
   - 带 `reason` 的失败项。
   - `fontSize` 异常偏小的区域（如明显低于同页中位字号或 `<= 12`），看图时区分正常小字注释与受窄框挤压需调整译文或断行的区域。
2. **整页对照核验**：打开 `qa_path` 对应的整页双拼图，结合清单核对图面与译文（严禁局部切片或放大）：
   - **左原右译**：左侧为原图，右侧为译图。
   - **黄色标记框**：当前区域处于待译状态。
   - **红色标记框**：当前区域异常保留原图（消字或排版失败），对照速查表修复。
3. **当场修复与记录**：发现瑕疵时对照速查表修复并选页复核；本组通过后将已检页数写入 `work/image/qa-progress.json`（如 `{ "checked": 20 }`）。
4. **续检与终稿**：中断恢复时读取进度文件，从未检组继续；全部通过且最新快照已有整册产物时进入交付，期间有局部修复的须在提交全部变更后重新整册出图。

## 质控速查

|观察到的图面现象|判定原因|处理动作|
|---|---|---|
|红色框保留原图且报告提示 `layout_no_fit`|排版放不下（字数过多、断行不当或字号过大）|按「字号与排版微调」调整断行、精简译文或试排字号；复杂连体气泡转分格|
|译文字号明显偏大、偏小或版面异常|自动字号与观感不匹配|按「字号与排版微调」，以 `report.json` 中的 `fontSize` 为基准批量试排并固化|
|无框文字外框覆盖插图或其他图面|外框圈入非文本区域|无需翻译则设为 `EXCLUDED`；确需翻译则收紧 `layout-areas/<pageId>/<regionId>.png` 掩码，重封包替换资产|
|消字处有原字残留、网点破损、明显涂抹，或报告提示 `erase_failed`|背景复杂导致消字效果差|按「补做轮廓填字与封包」，用 `prepareAndPack`（带 `update`）补做消字|
|画面有多个气泡，文字却挤在一侧|连体气泡未分格排版|按「已知格界的气泡拆合」切换分格排版，替换资产后补译|
|黄色框标出且图上仍为原文|条目遗漏翻译（处于待译）|补齐对应条目译文|
|关键文字保留原图未翻译|无框文字默认未启用|按「启用无框文字」将条目设为 `NONE` 并补译|
|页边广告、纯装饰字被擦除或残缺|误擦除无需翻译区域|在工程中将条目设为 `EXCLUDED`|
|对照双拼发现 OCR 文本明显错漏|OCR 识别偏差|更新对应条目的原文与译文|

## 异常修复分支

### 1. 已知格界的气泡拆合

**原则：以拆为主**。画面有多个明显气泡而文字堆在其中一侧时，一律执行拆分：

1. 在准备目录（或解包目录）调用 `image.splitBubble(preparedDir, { pageId, regionId })`（极少合回整泡时用 `image.mergeBubble`）；`regionId` 传整泡或任一子格均可定位同组。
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

### 3. 补做轮廓填字与封包

目视发现残字、补丁破损或报告 `erase_failed` 时，作为降级措施用笔画周围背景色填补（网点与纹理处需复核接缝）：

1. 复用同次扫描，将目标标记为 `{ pageId, regionId, contour: true }`。
2. 调用 `image.prepareAndPack`，将最新成功的准备目录传给 `update` 以沿用已有排版掩码（遇排版或字号问题转入「字号与排版微调」）。
3. 通过 `files.replaces` 替换资产并选页复核。

### 4. 字号与排版微调

1. 先调整显式换行或精简译文，选页复核。
2. 以 `report.json` 中的 `fontSize` 为基准，在 `image.render` 中传入 `pageIds` 与 `fontSizes`（原图像素整数 `>= 4`，`null` 恢复自动）批量试排预览，不改动工程与资产。
3. 满意后固化到准备目录并重封包替换：

```js
image.setFontSizes(preparedDir, [{ pageId, regionId, fontSize: 18 }]);
await image.pack(preparedDir, 'work/image/book.image');
```

### 5. 启用无框文字

无框文字默认 `EXCLUDED`，仅在承担以下角色之一时设为 `NONE` 并补译：

- **正文与剧情**：角色对白、独白、旁白或正文说明。
- **标题与关键线索**：章节标题、关卡名称，或理解剧情转折与场景切换所必需的信息。
- **透明贴图与 UI 主体**：任务目标明确要求翻译透明底文字图或界面贴图的主体文字。

氛围艺术字、拟音词及拿不准的内容默认保留原图。

# 交付说明

- **目录布局**：单语目录放译文版（`output_path`），双语目录放双语双拼图（`bilingual_output_path`），各自保留资产相对路径；QA 复核图（`qa_path`）与 `report.json` 不写入交付目录。
- **整册交付**：交付成果须来自省略 `pageIds` 的整册出图；当前最新快照已有通过 QA 的整册产物时直接复用，期间有局部修复的须在提交全部变更后重新整册出图。
- **汇报要点**：
  - 译文版与双语版输出目录路径、总页数与区域统计（取自整册 `report.json`）
  - 按页列出未翻译、消字失败或写字失败的区域编号与报告原因
  - QA 视觉复核覆盖范围及修复项；若因环境受限未查看成图，如实说明
