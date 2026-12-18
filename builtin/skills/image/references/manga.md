本文件提供有明确分镜格与封闭气泡框的黑白漫、彩漫、条漫及 `.image` 资产在各阶段的方法，配合主技能 `SKILL.md` 使用。维护或迁移旧 `.image` 包时，按需读取 [旧包维护与迁移](migration.md)。

流程约束：

- **QA 前不看图**：进入 QA 之前严禁经 `ws.emitImage` 或其他方式查看任何原图或中间图；前序仅靠文本无法敲定的称谓、人物关系或场景信息，先按语境暂定或记为未决。
- **全程整页视图**：放大不会恢复缺失细节，反而丢失分镜与语境；本流程严禁脚本切片或局部缩放。
- **封装粒度与透明图像**：同一批次目标图片整批封装为一个 `.image` 资产（单图批次同样单独封装）；支持全透明底、半透明纯色底及含透明边缘的图片，交付保留透明通道（`GIF` 为二值透明），QA 对照图以棋盘格衬底显示。

# 导入准备

先按 `SKILL.md`「环境与设备」确认 Python 依赖与本地推理模型齐备（仅成图或查看标注时无需检查模型）。随后在**同一次 `workspace_run` 脚本**中顺序完成整批 `scan` 与全选 `prepareAndPack`：

1. **整批扫描**：`sources` 每项提供 `path` 与以 `/` 分隔并保留原扩展名的 `relativePath`，整批传入 `image.scan`。
2. **全选封包**：收集全部已识别区域组成 `selected`，调用 `image.prepareAndPack` 一步生成全部区域（含 `bubble` 与 `unframed`）的消字补丁并封装为 `.image` 资产包。

```js
import { writeFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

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
|无框文字（`unframed`）|`EXCLUDED`|已预生成消字补丁但暂置待视觉裁决；未启用时保留原图，QA 确认属正文后填译文并设为 `PROCESSED`|

## 内容取舍

是否翻译取决于文字是否承担**作品本身的信息功能**，而不取决于字数或句式完整度：

- **应当翻译**：
  - 角色对白、独白与心声
  - 气泡框内（有明确边框或独立白底）的拟声词与音效词
  - 分镜内的旁白、时间地点说明、吐槽与搞笑警示框
  - 章节标题，以及独立整页／卷首专用的人物简介与梗概
  - 推动剧情、笑点或理解场景所必需的招牌、屏幕、纸条与海报
  - 任务明确要求翻译的封面、UI 贴图或透明底主体文字
- **应当排除（`EXCLUDED`）**：
  - 分镜框外的杂志与出版杂项：栏眉作品名、页边栏人物简介条、页边编者导语、周边／单行本／影视广告、社媒引导、下期预告、版权与虚构免责声明
  - 无框手绘拟声词、拟态词与氛围艺术字
  - 背景杂乱细字、页码、水印、扫图标记、孤立注音假名残片与不可还原的 OCR 乱码

翻译与纯文本审校阶段保持 `unframed` 的初始状态；对 `NONE` 气泡，仅排除凭原文即可确认的广告、页码和 OCR 乱码，其余先译。

# 翻译后检查

- **无框文字与补丁**：默认按 OCR 分组的外接区域自动换行排版并避让相邻区域；导入阶段已预生成笔画级消字补丁，仅在 QA 发现残字、误擦或范围不足时才调整掩码，不主动重画。
- **换行与空白**：
  - 译文默认不手动插入换行，交由排版引擎自动折行；仅标题、宣传框等需固定分行时显式使用 `\n`（单 `\n` 紧邻换列并保持上缘对齐，空行 `\n\n` 插入空白列并拆分文本组）。
  - 保留有意义的显式空格，不用空格代替标点或换行；**纯空白译文视为空译文，成图时仅消字不写字**。
- **标点与连体气泡**：
  - 句中按目标语言自然使用标点；原文句末无句号或逗号时，译文句末不得自行补加。
  - 竖排连续问叹号自动纵中横（每组最多 `3` 个占一格），正常书写即可；连体气泡按阅读流向核对上下文衔接。

# 写回与验证

## 1. 写回成图

提交变更后，在同一次 `workspace_run` 中调用 `generateFiles()` 取得写回快照，再按阶段调用 `image.render(options)` 处理 `writeback.files` 中的 `.image` 资产：

|字段|必填|说明|
|---|---|---|
|`asset_path`|是|工程中以 `.image` 结尾的资产路径|
|`source`|是|原稿投影目录，通常为 `sources/<asset_path>`|
|`input`|是|`generateFiles` 生成的整册写回文件 `items.json`|
|`output`|是|本次成图输出目录（须为尚未存在的新路径）|
|`mode`|否|`"qa"`（仅 QA 对照图与报告）、`"deliver"`（仅单语译图、双语对照图与报告）、`"all"`（默认）|
|`pageIds`|否|指定页面 `pageId` 数组时仅渲染指定页，省略时生成整册|
|`fontSizes`|否|字号临时覆盖项 `[{ pageId, regionId, fontSize }]`|

- **首轮全册 QA / 定点复核**：传 `mode: 'qa'`，返回 `{ qa_path, report }`；定点复核或指定页精修时传入目标 `pageIds`。
- **整册交付**：全部变更提交收口后，省略 `pageIds` 并传 `mode: 'deliver'`，返回 `{ output_path, bilingual_output_path, report }`。

```js
import path from 'node:path';
import { generateFiles } from '@lg/project';
import * as image from '@lg-skill/image/scripts/image.mjs';

const generated = await generateFiles();

// 首轮 QA 传 mode: 'qa'；全部修复收口后改为 mode: 'deliver' 并输出到新目录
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

`report.path` 指向 `report.json`（含 `summary` 与 `files[]`）：每页含 `pageId`、`path`、`qa` 与 `entries[]`；每项含 `regionId`、`row`（工程 `row_number`）、`kind`（`bubble`／`unframed`）、`output`（`translated`／`original`），成功绘字带原图像素 `fontSize`，失败带 `reason`。

## 2. QA 集中视觉复核

### 第 1 轮整册核验

按 `report.json` 的 `files` 逐组核验，每组 `10` 页，每组使用独立的 `workspace_run` 查看：

1. **对齐条目**：在当前资产的工程快照中按 `row_number === entry.row` 查找 `item_id`、`src`、`dst` 与 `status`（备用版式会让行号不连续，不得按数组下标取值）。
2. **查看整页**：按 `files[].qa` 相对 `qa_path` 解析双拼图路径，同组以 `await Promise.all(paths.map((file) => ws.emitImage(file)))` 并发查看。
3. **核对范围与高风险无框**：左图为纯净原图，右图仅标出 `output === "original"` 的区域。按下表对照 `entries`、框上 `regionId` 与画面位置双向裁决；启用无框文字时若发现其压在复杂插图或网点上、紧贴人物面部、跨分镜线或含密集多行文本，将该页记入高风险待复核清单。
4. **核对语境与成图**：结合画面核实前序暂定／未决的称谓与指代；排查 OCR 错漏、残字、误擦、网点或透明边缘破损、错行、跨框线与多泡合排，重点核查 `fontSize <= 12` 或显著低于同页中位数的区域，区分正常小字与窄框挤压。

|右图与报告|核对与处理|
|---|---|
|青细框，无 `reason`|逐项核对无框文字与被排除／跳过气泡：应译正文与线索填译文并设为 `PROCESSED`，**不得以无框为由笼统跳过，也不得脱离画面仅凭原文启用**；切勿借用邻近误检框补译|
|黄粗框，`translation_incomplete`|补齐缺失译文；确认属排除类别的条目设为 `EXCLUDED`|
|红粗框，`erase_failed`|检查消字补丁，按「区域掩码、补消字与漏检补录」补消字|
|红粗框，`layout_no_fit`|先调整断行或精简译文，仍放不下时拆分区域或固定字号|
|无标记框，`output === "translated"`|核对已译内容与仅消字的空白译文：误译杂项设为 `EXCLUDED`，应译却缺字时排查译文、OCR 与区域边界|
|无译文且无标记框，无对应条目|先排查是否被并入邻区；仅确认漏检**应译正文或关键线索**时用 `inspectPage` 定位并用 `editRegions`（`create`）补录|

### 处理分级与止损边界

常规自动 QA 只修复阻断阅读或破坏准确性的硬缺陷，不因观感细节陷入多轮拉锯：

|级别|范围|常规自动 QA 策略|
|---|---|---|
|硬缺陷（必须修复）|漏译应译正文或关键线索、误译杂项、黄／红框失败项、明显 OCR 错漏或跨界黏连、严重多泡合排、窄框挤压致极小难读、大面积残字／明显误擦／网点或透明边缘破损、字底融色或遮挡致不可读|第 1 轮核验后一次性合批修复|
|软瑕疵（直接放行）|漏检的孤立单字语气／拟声小泡、可读前提下的字色深浅、轻微倾角偏差、轻微碰边或网点微瑕、主观字号偏好|不调用 `inspectPage`、补录、改包或试排，直接放行|

### 合批修复与看图上限

- **记录进度**：每组核验后将已查页、待修项与高风险待复核页按资产记入 `work/image/qa-progress.json`，中断后从未完成处继续。
- **合批提交顺序**：
  1. **纯条目变更**：整册核验后先合并提交一次 `items.updates`（启用无框、排除杂项、改译文与断行、修正 OCR 错漏或剥离黏连广告均无需换包）。
  2. **硬缺陷改包**：存在须修改几何、消字、分格或元数据的硬缺陷时，按资产合批执行「异常修复分支」封包，再按 `project-operation` 单独提交一次 `files.replaces`（不可与 `items.updates` 混批，自动继承已有译文）。
  3. **补译新增条目**：换包新增或拆分出待译条目时，基于最新快照补译并提交一次 `items.updates`。
- **看图上限**：常规自动流程上限为 **1 轮整册 + 最多 1 次定点复核，严禁进入第 3 轮看图循环**：

|改动情形|验收与看图动作|
|---|---|
|无改动|基于当前快照以 `mode: 'deliver'` 整册出图交付|
|仅纯条目变更，且无高风险无框页|基于最新快照直接跑整册 `mode: 'deliver'` 并检查 `report.json`；零失败项且无异常挤压小字时直接交付，不再二次看图；若出现失败项或异常小字，仅对异常页做 1 次 `mode: 'qa'` 定点复核与修正后重出终稿|
|有改包，或存在高风险无框页|仅对改包页与高风险无框页跑 `mode: 'qa'` 做最多 1 次定点 `emitImage` 复核；收口修正后跑整册 `mode: 'deliver'` 并核对最终 `report.json`|

- **止损与用户指定精修**：定点复核后仍代价过高的个别区域允许恢复原图（设为 `EXCLUDED`）并在交付汇报说明；用户明确指定特定页面精修时，围绕指定页执行异常修复与 `mode: 'qa'` 选页复核。

## 3. 异常修复分支

所有输出目录（`outDir`）与归档路径（`archivePath`）均须为尚未存在的新路径。同一资产涉及多项包修改时，先完成结构调整（气泡拆合、`repartitionAndPack`、`editRegions`），再在最新返回的 `directory` 上叠加元数据修改（字号／角度／字色），最后用 `image.pack(directory, archivePath)` 封包（单次 `repartitionAndPack` 或 `editRegions` 直接使用其产出的归档），统一提交一次 `files.replaces`。

### 已知格界的气泡拆合

以拆为主。画面有多个明显气泡而文字堆在其中一侧时，调用 `image.splitBubble(preparedDir, { pageId, regionId })`（合回整泡用 `image.mergeBubble`；传整泡或任一子格 ID 均可）：

- 返回 `{ status: "prepared" }`：封包并提交替换。
- 返回 `{ status: "repartition_required" }`：无预置对应关系，转入下节重新划分格界。

### 重新划分格界与封包

1. 调用 `image.inspectGroup(scanDir, { pageId, group }, previewPath)` 生成整页编号图，从返回的 `lines` 读取 OCR 框编号。
2. 按阅读顺序将每个 OCR 框恰好编入一组，调用 `image.repartitionAndPack(scanDir, { pageId, group, parts: [{ textBoxIds, translate: true }, ...] }, preparedDir, outDir, archivePath)` 生成新准备目录与归档并提交替换。

### 区域掩码、补消字与漏检补录

基于既有准备目录（不依赖 `scanDir`），支持多页一次合批编辑并封包：

|修复场景|核心参数|说明|
|---|---|---|
|补消字或换消字模式|`{ pageId, regionId, erase: "auto" \| "contour" }`|用于 `erase_failed` 或复杂网点涂抹降级 `"contour"` 环带填补（传整泡 ID 自动展开到全部子格）|
|增量扩／裁／换掩码|`{ pageId, regionId, mode, target?, polygons, erase? }`|`mode` 优先 `"add"`（另有 `"remove"`／`"replace"`）；`target` 默认 `"both"`，仅扫残边传 `"erase"`，仅收紧排版传 `"layout"`；须传物理区域 ID|
|补录漏检区域|`{ pageId, create: { kind, direction, message, polygons, erase?, textColor?, angle? } }`|`kind` 取 `"bubble" \| "unframed"`，`direction` 取 `"vertical-rl" \| "horizontal-tb"`，倾斜物件可附顺时针度数 `angle`；复杂底新建 `unframed` 自动走笔画分割与邻字遮蔽；新增编号见返回 `created`|

确需画多边形（`0~1000` 归一化顶点，4 点即矩形）时，先调用 `image.inspectPage(preparedDir, { pageId, regionIds? }, previewPath)` 输出刻度轮廓图（绿=排版、洋红=消字），结合返回的 `regions[].boxNorm`（`[x1, y1, x2, y2]`）报点，再调用一次 `image.editRegions` 合批封包：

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
);
```

### 字号、角度与字色微调

仅修改清单元数据，无需重做消字或掩码：

- **字号**：先调整换行或精简译文；仍需固定字号时，以 `report.json` 的 `fontSize` 为基准在 `image.render` 传 `pageIds`、`mode: 'qa'` 与 `fontSizes`（原图像素整数 `>= 4`，`null` 恢复自动）批量试排，确认后调 `image.setFontSizes(preparedDir, [{ pageId, regionId, fontSize }])` 固化。
- **角度**：扫描已自动估算倾角，**不要为普通区域主动猜测填写角度**；仅在明显误倾或斜排物件偏差显著时（可先经 `inspectPage` 查看当前 `angle`），调 `image.setAngles(preparedDir, [{ pageId, regionId, angle }])` 修正（顺时针 `(-180, 180]`，传 `0` 或 `null` 归正）。
- **字色**：仅在强光晕误取描边色、字底融色或双态按钮明显失真时，调 `image.setTextColors(preparedDir, [{ pageId, regionId, textColor: [r, g, b] }])` 修正。

# 交付说明

- **目录布局**：单语目录放译文版（`output_path`），双语目录放双语双拼图（`bilingual_output_path`），各自保留资产相对路径；`report.json` 与 QA 图不写入交付目录。
- **整册出图**：交付成果须来自最新快照上省略 `pageIds` 的 `mode: 'deliver'`（或 `'all'`）整册出图。
- **汇报要点**：
  - 译文版与双语版输出目录路径、总页数与区域统计（取自最终整册 `report.json`）
  - 按页列出未翻译、消字失败、写字失败及因止损保留原图的区域编号与原因，保留的轻微软瑕疵简述概况即可
  - QA 视觉复核覆盖范围（区分整册核验与定点复核页数）、翻译范围调整（启用与排除条数）及异常修复项；因环境受限未查看成图时如实说明
  - **精修提示**：明确告知用户针对特定页面的进一步精修（手调掩码、字色、角度、字号或补录极小字）耗时较长且收益不确定，如需精修可指定页面提出
