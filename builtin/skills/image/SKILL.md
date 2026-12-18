---
name: image
description: 翻译、审校、分析、修改图片前必须加载
---

本技能提供三类静态图片资产的端到端翻译、核验与交付方法：**常规漫画**、**CG 漫画**、**游戏 UI 与独立平面图文**。自定义覆盖本技能时，须一并保留同包 `scripts/` 下的全部 `.mjs` 与 `.py` 脚本。

阶段例外（仅按命中的流程生效）：

- **常规漫画（[manga.md](references/manga.md)）**：QA 之前跳过 `glossary` 的原稿图像核验与 `translation` 的「可见文本补漏」，暂不启用 `unframed` 条目，且进入 QA 前严禁查看任何原图或中间图。
- **CG 漫画（[cg.md](references/cg.md)）与游戏 UI／独立平面图文（[ui.md](references/ui.md)）**：跳过 `translation` 的「可见文本补漏」（可见文本已在导入盘点与去字复扫闭环），允许按需使用拼图与局部放大完成定位、防错位核对和验收。

全局约束：

- **开场提醒**：加载本技能后提醒用户「使用 Gemini 等视觉能力较强的模型以获得更佳效果」。
- **先分流再执行**：先在「来源调查」确定唯一适用流程并通过 `read_skill` 加载对应 `references/*.md`，不得跨流程混用默认规则。
- **格式与保真契约**：支持 `PNG`、`JPEG`、`WebP`、`BMP`、`AVIF` 与单帧 `GIF`（多帧动图保持原字节直通并告知用户）；原稿全程只读，交付严格锁定原格式、原通道模式（全不透明 `RGBA` 保持 4 通道不静默降为 `RGB`）、透明通道（`GIF` 为二值透明）、PNG 显示块与 JPEG 色度子采样。
- **看图纪律**：单次 `ws.emitImage` 最多 `10` 张；CG/UI 流程的小控件、低置信度项与局部细节一律经 `image.makeCropSheet` 拼成单张后再查看。

# 来源调查

按 `project-operation` 调查来源，确认适用范围与所属流程（只读取材料，不写入工程）。适用范围为独立图片、扫描漫画、CG 漫画、游戏 UI 贴图、已有 `.image` 或图片类 `.generic` 资产，以及用户按 `project-operation` 明确指定的游戏图片（不主动扫描游戏其余图片）。

## 1. 已知类型或已有资产直通

符合以下任一条件时，**直接加载对应流程文件，不运行盘点脚本也不查看代表拼图**：

|已知情形|加载入口|附带技能|
|---|---|---|
|已有 `.image` 资产，或明确为常规漫画／黑白漫／彩漫／条漫|`read_skill("image", "references/manga.md")`（旧包维护另读 `references/migration.md`）|无|
|已有图片类 `.generic` 资产|读取 `sources/<file_path>/manifest.json` 的 `workflow`，对应加载 `references/cg.md` 或 `references/ui.md`|`generic-package`|
|明确为 CG 漫画、同人 CG 集或差分连环画|`read_skill("image", "references/cg.md")`|入工程时加载 `generic-package`|
|明确为游戏 UI 贴图、图标、像素素材或独立平面图文|`read_skill("image", "references/ui.md")`|入工程时加载 `generic-package`|

## 2. 类型不明时的客观分型

仅提供图片路径且凭目录名、扩展名无法确定归属时，先按「导入准备」的「环境与设备」确认 Python 依赖就绪（仅盘点无需下载推理模型），再运行纯 CPU `image.triageSources` 获取元数据与 `1` 张代表拼图：

```js
import * as image from '@lg-skill/image/scripts/image.mjs';

// sources 每项为 { path: 绝对路径, relativePath: 以 / 分隔的相对路径 }
const triaged = await image.triageSources(sources, 'work/image/triage', {
  contactSheet: true,
  maxTiles: 12,
});
console.log(triaged.summary, triaged.contactSheet);
```

调用 `1` 次 `ws.emitImage(triaged.contactSheet)` 查看代表拼图，按下表加载对应流程文件：

|画面与结构特征|流程文件|工程载体|典型素材|
|---|---|---|---|
|有明确分镜格与封闭气泡框为主|`references/manga.md`|`.image`|黑白漫、彩漫、条漫、杂志单行本|
|无封闭气泡、文字直接压画面或半透明对话栏；多页同尺寸或连续差分场景；多角色彩字、描边或发光竖排为主|`references/cg.md`|`.generic`（或本地直出）|同人 CG 集、视觉小说事件 CG、差分连环画|
|游戏按钮、菜单、图集、教程面板、透明文字层、像素招牌；或无分镜独立平面图文|`references/ui.md`|`.generic`（或本地直出）|游戏 UI 贴图、精灵图集、RPG 像素招牌、海报、封面、说明书、软件截图|

## 3. 混合批次与跨界页

|混排情形|拆合策略|执行边界|
|---|---|---|
|多子目录分属不同大类（如 `cg/` 与 `ui/` 并存）|按子目录拆分为独立批次，分别走对应流程，收尾统一汇总交付|各批次沿用各自载体与验收闭环|
|常规漫画（`.image`）批次夹带特效封面或数值状态表|仅在**来源已知或 QA 阶段发现**时拆出，作为独立 CG/UI 子批次处理|**严禁为排查跨界页在漫画 QA 前提前看图**|
|CG 批次夹带零星封面、RPG 数值表或插页|留在原 CG 批次内，通过 `styles` 与 `pageRules.protected` 直接承接|无需额外拆包|

# 导入准备

先按本节确认环境与共享契约，再执行已加载流程文件的「导入准备」章节。

## 环境与设备

所有流程共用 `@lg-skill/image/scripts/image.mjs` 声明的 6 个 Python 依赖与 6 个本地推理模型。首次执行前先在独立的 `workspace_run` 中核对缺口（仅执行纯 CPU 盘点、纯确定性 UI 去字、常规漫画成图或查看标注时，省略 `missing_models()`）：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';

const missingPip = uv.missing(image.PIP_DEPENDENCIES);
const missingModels = image.missing_models(); // 无需本地推理模型时省略
console.log({ missingPip, missingModels });
```

1. **无缺口**：直接进入后续步骤。
2. **有缺口**：先告知用户待更新的共享依赖或模型（全套模型约 130 MB，跨工程复用），再在独立调用中只补缺项：
   - Python 依赖：`await uv.run(['add', ...missingPip])`
   - 推理模型：`await image.prepare_models()`
   - 准备失败时如实报告原始错误。
3. **跨调用生效**：安装或升级依赖后，必须在**下一次** `workspace_run` 中再运行推理或图像处理脚本。
4. **设备选择与降级**：
   - 默认省略设备参数（优先独立显卡或 macOS 硬件 GPU，其余使用 CPU）；仅在用户指定 CPU 或排查故障时显式传 `'cpu'`（`image.scan(sources, dir, 'cpu')`，其余接口在末尾 `options` 传 `{ device: 'cpu' }`）。
   - 脚本内部自动按需管理不可重入的 `gpu` 租约，**外层脚本不得重复申请 `gpu` 租约**；多工程排队期间等待即可，不要重跑。
   - WebGPU 故障时脚本自动降级 CPU；若日志或返回值 `runtime.fallback` 提示降级，向用户说明原因并直接沿用结果。

## CG 与 UI 载体与闭合清单

仅 `references/cg.md` 与 `references/ui.md` 适用（常规漫画 `.image` 沿用 `references/manga.md` 专有契约）：

- **坐标系与颜色**：`box` 为原图像素 `[x, y, width, height]`，`polygons` 为原图像素三维数组 `[[[x, y], ...]]`，透视 `quad` 为左上起顺时针 4 个目标角点 `[[x0, y0], [x1, y1], [x2, y2], [x3, y3]]`；颜色为 `[r, g, b]` 整数数组（兼容 `"#rrggbb"`），半透明叠层色为 `[r, g, b, a]`。
- **载体模式**：按是否入工程及 `triageSources` 返回的 `summary.uniqueBytes`（去重唯一原图总字节数）三选一，不得混用：

|模式|适用条件|产物结构|原图与恢复边界|
|---|---|---|---|
|入工程自包含（`sourceMode: "embedded"`）|入工程且 `uniqueBytes <= 64 MiB`|`.generic` 含 `items.json`、`manifest.json`、`README.md` 与 `originals/<relativePath>`|完全满足 `generic-package` 自包含契约，脱离原目录与 `work/` 可独立写回|
|入工程外链校验（`sourceMode: "external"`）|入工程且 `uniqueBytes > 64 MiB`|`.generic` 含 `items.json`、`manifest.json`、`README.md`，原图留在外部目录并将绝对路径记入工程知识「本地路径」|写回前强校验原图存在且 `sha256` 一致，缺失或改动即中止报告；**交付须明示依赖本机原图目录，不支持跨机恢复**|
|本地直出（`sourceMode: "local"`）|用户明确不入工程、直接输出译图与对比图|不创建 `.generic`，在 `work/image/<cg\|ui>/` 落盘同一结构的 `manifest.json` 与 `items.json`|译完后沿用同一去字、排版、硬门禁与视觉验收管线|

- **包内 `README.md`**：入工程模式必须在 `README.md` 中写明适用技能（`image` 含对应流程文件、`generic-package`）、Python 依赖清单、写回步骤，并**显式声明本资产支持双语拼接对比图写回能力**。
- **`items.json`**（仅收录待译文本项；`0` 基下标对应工程 `row_number`；入工程前须经 `generic.read_generic_items(records)` 校验）：

```json
[
  {
    "message": "原文",
    "name": "可选说话人，无则省略",
    "relativePath": "subdir/001.png",
    "regionId": "r001",
    "direction": "vertical-rl | horizontal-tb",
    "box": [120, 80, 48, 320],
    "polygons": [[[120, 80], [168, 80], [168, 400], [120, 400]]],
    "styleKey": "narrator",
    "erase": {
      "strategy": "auto",
      "extendY": true,
      "useTextMask": true,
      "allowLinearLuma": false,
      "maskThreshold": 0.36
    },
    "render": {
      "quad": [[0, 0], [100, 0], [100, 40], [0, 40]]
    }
  }
]
```

- **`manifest.json`**（全量源表与页级规则的唯一真源，保证跨会话确定性写回）：
  - `schemaVersion`: `1`
  - `workflow`: `"cg" | "ui"`
  - `sourceMode`: `"embedded" | "external" | "local"`
  - `deliveryMode`: `"full" | "changed-only"`（默认 `"full"`：输出全量原相对路径图片、未改动页原字节直通；仅当用户要求增量替换目录时设为 `"changed-only"`）
  - `jpegSubsampling`: `"preserve" | "4:4:4"`（默认 `"preserve"`）
  - `styles`: `{ [styleKey]: StyleSpec }`
  - `files`: `triageSources` 产出的全量 `files` 数组，每项补记 `disposition: "translate" | "passthrough" | "isolated"` 与可选 `reason`
  - `pageRules`: `{ [relativePath]: { protected?: Box[], donors?: (string | { path: string, excludeBoxes?: Box[], allowBoxes?: Box[] })[], compositeFrom?: string, compositeOverlay?: { box: Box, fill: [r, g, b, a], borderWidth?: number, borderColor?: [r, g, b, a] } } }`

# 原稿与条目

执行已加载流程文件的「原稿与条目」章节。

# 翻译后检查

执行已加载流程文件的「翻译后检查」章节。

# 写回与验证

常规漫画直接执行 `references/manga.md` 的「写回与验证」；CG 与 UI 先遵循本节共享对齐与闭环验收契约，再执行对应流程文件的「写回与验证」。

## CG 与 UI 状态对齐与验收闭环

1. **原图校验与工程状态对齐**：
   - 入工程模式调用 `const generated = await generateFiles()`，同时读取 `sources/<asset>/manifest.json`、`<generated.writeback.input_path>/<asset>/items.json` 与同版本工程条目快照 `await ws.readDataset("items", { file_path: asset })` 按 `row_number` 严格对齐（**严禁通过比较 `dst === src` 推断翻译状态**）；`sourceMode === "embedded"` 从 `sources/<asset>/originals/` 读原图，`"external"` 从工程知识「本地路径」读原图并强校验全量原图存在且 `sha256` 一致（缺失或被改即中止报告）。
   - 本地直出模式直接读取 `work/image/<cg|ui>/manifest.json` 与 `items-translated.json`（每项含 `text` 或 `status`），同样校验原图 `sha256`。

|条目状态|去字与写回行为|
|---|---|
|`PROCESSED` 且最终文本非空白|纳入 `eraseBatch` 擦除原字，并在 `renderStyled` 绘制最终译文|
|`PROCESSED` 且最终文本为空白|纳入 `eraseBatch` 擦除原字，不绘制字层（仅消字）|
|`EXCLUDED` 或其余未完成状态|**不擦除、不绘字**，原图像素原样保留（严禁将回退的源文本重绘回画面）|

2. **4 步交付验收闭环**：
   1. **写回与对比图**：完成去字、排版与对比图输出；任一页面返工后必须重新生成受影响译图与对比图。
   2. **0 Token 硬门禁全绿**：调用 `image.auditDelivery` 并确认 `passed === true`；**任何视觉返工或回退原图后必须重跑 `auditDelivery` 确认全绿，严禁绕过**。
   3. **目视核验与分级止损**：发现**硬缺陷**时合批修复并回到第 1 步，**视觉返工最多 2 轮**；仅存在**软瑕疵**时直接放行。
   4. **两个确定性异常收口出口**：
      - **达 2 轮上限仍存局部硬缺陷**：将该受影响区域回退为原图像素（或整页保留原图直通），重跑 `auditDelivery` 确认全绿，并在交付汇报「剩余限制」逐路径逐区域如实说明；
      - **运行环境受限无法调用 `ws.emitImage`**：确保 `auditDelivery`（及适用时的 `auditResidual`）全绿，在汇报中明示「受运行环境限制，未执行视觉目视核验」，不得冒充已看图验收。

# 交付说明

执行已加载流程文件的「交付说明」章节；入工程模式按 `project-operation` 的「导出与交付」接入 `translated_path` 与 `bilingual_path` 交付。
