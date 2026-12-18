本文件提供游戏 UI 贴图（多态按钮、菜单、精灵图集、教程面板、透明文字层、RPG 像素招牌）及无分镜独立平面图文（海报、封面、说明书、软件截图）在各阶段的方法，配合主技能 [SKILL.md](../SKILL.md) 与 `generic-package`（入工程时）使用。

工作目录约定：中间产物统一隔离在 `work/image/ui/`（`triage/`、`ocr.json`、`clean/`、`cache/`、`out/`、`isolated/`、`compare/`、`layout.json`、`manifest.json`）。

# 导入准备

## 1. 全量盘点、结构分桶、定位与防错位核验

先按 `SKILL.md`「环境与设备」确认 Python 依赖就绪（纯确定性去字且不运行本地 OCR 时免下载推理模型；需本地 OCR 或复杂插画 LaMa 兜底时补齐模型）：

1. **全量盘点**：若「来源调查」尚未生成 `index.json`，调用 `image.triageSources(sources, 'work/image/ui/triage')`，核查 `summary.animatedFiles`（多帧动图标为 `passthrough` 并在汇报中告知用户）。
2. **结构分桶**：结合「原稿与条目」的「内容取舍」，按子目录、精确尺寸（含常态/选中态 1px 差）、透明通道与画面特征将唯一原图分为：**原样保留桶**、**多态按钮桶**、**精灵图集与特效桶**（核对真实网格尺寸与帧序，不轻信文件名为“无字版”）、**同底图面板/教程桶**、**≤13px 像素招牌桶**、**独立平面图文桶**、**独立文字层隔离桶**。
3. **精准定位与识字**：
   - 面板与平面大图可用 `image.ocrBatch(bigFiles, 'work/image/ui/ocr.json', { clusterColumns: false })` 初筛，最终以原图目视与像素坐标为准；
   - 精灵图集与精细控件调用 `image.makeCropSheet(crops, 'work/image/ui/grid.png', { grid: true, scale: 2 })` 读取精确像素坐标；
   - 大批艺术字小按钮可按需调用 `batch_llm_request` 并行辅助识字；
   - 同步排查**虚焦/缩放派生图**（只改清晰版会导致另一场景仍露原文）与**不透明区内部保护图标/箭头**（记入 `pageRules[rel].protected`）。
4. **强制防错位核验（杜绝 Off-by-one）**：
   - **严禁假设同目录编号连续、严禁跳号时顺序推算下一项、严禁假设精灵图集多态左右对称或破损图块与完好图块坐标相同**；
   - 成组小按钮与图集子格必须调用 `image.makeCropSheet(items, 'work/image/ui/check-labels.png', { columns: 2 })`（每项传 `{ path, box?, label: "#序号 相对路径: 原文 -> 暂译" }`，列宽自动适配完整标签）生成成对核对表，目视确认 `100%` 零错位。

## 2. 落盘清单与封装提交

按 `SKILL.md`「CG 与 UI 载体与闭合清单」根据 `index.summary.uniqueBytes` 选定 `sourceMode`：

- **入工程**：准备 `stageDir`（`items.json` 经 `generic.read_generic_items(records)` 校验、`manifest.json` 设 `workflow: "ui"`、`README.md`；`embedded` 模式一并拷入 `originals/<relativePath>`，`external` 模式将本机原图根目录记入工程知识「本地路径」），调用 `await generic.pack(stageDir, 'work/image/ui/ui.generic')` 并按 `project-operation` 提交。
- **本地直出**：将 `manifest.json`（`sourceMode: "local"`）与待译 `items.json` 写入 `work/image/ui/`，跳过封包提交。

# 原稿与条目

## 内容取舍

导入建库前与审校阶段共用以下定性标准，严禁按外貌一刀切（混合素材按区域判断，不得见一处装饰字就跳过整张图）：

|类别|处置|范围|
|---|---|---|
|应当翻译|`translate`（入 `items.json`）|承担操作、导引、设定或剧情功能的按钮、菜单、标题、标签、教程说明、招牌、价格/箭头/帧序说明、物品/任务提示及有明确语义的招式名|
|原样保留|`passthrough`（不擦不译）|通用属性与状态缩写（`HP`/`MP`/`PW`/`AC`/`ATK`/`AGI` 等）、键盘按键标识、品牌与版权标志、纯数字/电话、已是目标语言的汉字、纯图标图案、无实际语义的装饰拟声词、模糊极小无法可靠辨认的远景字（严禁猜测编造）|
|独立文字层隔离|`isolated`（隔离存放）|原画涉及不适合整图重制、只应单独交付中文界面元素/文字层的素材；严禁放入主替换目录，不混入普通整图对比拼图|

## 术语与批量翻译

包内 `items.json` 的 `0` 基下标对应工程条目 `row_number`。先经 `glossary` 与 `batch_item_translation` 统一系统术语、菜单名、技能名与角色名。

# 翻译后检查

- **多态一致与 UI 精简**：同一按钮的常态、悬停、按下、禁用多态必须复用同一译文与一致字号；表达贴合目标语言 UI 习惯（如 `20-50% OFF` 译为 `5-8折`），窄框与 `<= 13px` 像素招牌主动精简字数，避免横向挤压失真。
- **专名暂译清单**：无官方译名的作品主标题、人名与店名记入暂译清单，交付时显式标明「暂译」。

# 写回与验证

严格执行 `SKILL.md`「CG 与 UI 状态对齐与验收闭环」，按以下步骤完成 UI 写回与核验：

## 1. 确定性优先背景重建

对齐原图与工程状态后，调用 `image.eraseBatch(jobs, { cacheDir: 'work/image/ui/cache', requireModels })`（纯确定性批次传 `requireModels: false` 零模型运行；绝不盲用模型涂抹 UI 控件）：

|层级|适用对象|处理方式|
|---|---|---|
|**L0 直通与复用**|无待擦区域或字节相同的重复原图|无待擦区域原样保留；重复原图在渲染阶段经 `copyFrom` 复用主图成品|
|**L1 安全跨图底板（`donors`）**|共用底板的多页教程、帮助面板或多态组件|互传同尺寸 `donors`，脚本自动扣除供图自身文字区；局部破损或差异格改用 `{ path, excludeBoxes?, allowBoxes? }` 锁定安全区|
|**L2 高确定性重建**|纯平、透明、半透明发光按钮、规则渐变或简单纹理|半透明控件自动检测 Alpha 残影并同步修补 RGB+Alpha 锁底板；`strategy: "auto"` 仅走 `transparent` / `solid`；规则单向渐变显式传 `"gradient"`，简单小修显式传 `"cv_inpaint"`|
|**L3 限域 LaMa 兜底**|L1/L2 无法重建的复杂插画底图|限域运行 `LGTextMask + lg_lama`（保护区自动剔除，缓存键绑定模型权重指纹）|

## 2. 双轨渲染与拼接对比图

组装 `renderJobs`（`isolated` 资产仅导出至 `work/image/ui/isolated/`，严禁写入主输出目录 `work/image/ui/out/`）：

```js
import * as image from '@lg-skill/image/scripts/image.mjs';

const rendered = await image.renderStyled(renderJobs, {
  layoutOutput: 'work/image/ui/layout.json',
  jpegSubsampling: manifest.jpegSubsampling ?? 'preserve',
});
console.log('paletteUpgraded:', rendered.paletteUpgraded);

const compared = await image.buildCompare(comparePairs, 'work/image/ui/compare', {
  packSmall: true,
  smallEdge: 560,
  maxPerSheet: 8,
});
```

- **矢量轨（默认 4× 超采样）**：自动接入 `ws.fontsDirectory` 随附字体（`LGBaseFont`）与系统字体、`cmap` 缺字回退、避头折行与英文词不断裂、双轴 `fitBox` 限框、垂直渐变、双描边、外发光、投影、斜切、旋转及预乘 Alpha 透视映射 `quad`。
- **像素轨（`<= 13px` 像素招牌）**：设 `style.pixel = true`（支持最小 `6px`，优先检索 `ws.modelsDirectory/fonts` 本地像素字体，自动启用 1-bit 硬边渲染防发糊）；昼夜或多灯箱变体按对应时段采样字色。
- **格式与对比图**：严格锁定原尺寸（含多态 1px 差）、原通道模式、PNG 显示块与 GIF 二值透明/帧元数据；原 `P` 调色板 PNG 超 `256` 色升级真彩时记录于 `rendered.paletteUpgraded`；对比图自动对深色透明素材切浅色棋盘格衬底。

## 3. 硬门禁与终版防错位／双底色目视核验

1. **0 Token 硬门禁全绿**：调用 `image.auditDelivery` 并断言 `passed === true`，同时复查 `warnings.alphaAreaShift`：

```js
const report = await image.auditDelivery({
  indexPath: 'work/image/ui/triage/index.json',
  outputDir: 'work/image/ui/out',
  layoutPath: 'work/image/ui/layout.json',
  deliveryMode: manifest.deliveryMode ?? 'full',
  isolatedPaths,
  paletteUpgraded: rendered.paletteUpgraded,
  jpegSubsampling: manifest.jpegSubsampling ?? 'preserve',
  protectedByPath,
  compareFiles: compared.files,
  checkResidualKana: sourceLanguage === 'ja' && targetLanguage !== 'ja',
});
```

2. **终版目视核验**：
   - 成组小按钮与精灵图集以最终译文复核 `image.makeCropSheet` 成对核对表，确认零错位、零漏译（**硬门禁不替代此步**）；
   - 对透明按钮、外发光、厚描边与复杂招牌调用 `image.makeCropSheet(crops, path, { dualBg: true, scale: 2 })` 在深浅双棋盘格底检查透明边缘、残笔与光晕直边，像素字按原尺寸验读。
   - **硬缺陷（必须修或达 2 轮上限后回退原图）**：按钮编号错位或状态互换、Alpha 半透明鬼影、漏译或误译、破坏保护区箭头/图标、光晕或描边被切直边、笔画粘连不可读、文字溢出控件框、格式/通道模式/透明通道损坏。
   - **软瑕疵（直接放行）**：可读且风格协调前提下的细微字重或字距偏好。

# 交付说明

- **交付物**：单语成品目录、独立文字层目录（如有，与主替换目录严格隔离）与拼接对比图目录均不混入 `work/` 临时文件。
- **汇报要点**：各交付目录路径；明确分母统计（总原文件数 = 翻译替换数 + 独立文字层数 + 原样保留数，另报去重唯一原图数与重复复用数）；`sourceMode`（`external` 时声明依赖本机原图目录、不支持跨机自包含恢复）；`auditDelivery` 通过结果；`rendered.paletteUpgraded` 超色升级清单（如有）、暂译专名清单、剩余限制（如有），以及「未在目标游戏内进行实机装载与交互验证」的边界提示。
