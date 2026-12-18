本文件提供无封闭气泡、文字直接压在画面或半透明对话栏上的 CG 漫画、同人 CG 集与视觉小说差分连环画在各阶段的方法，配合主技能 [SKILL.md](../SKILL.md) 与 `generic-package`（入工程时）使用。

工作目录约定：中间产物统一隔离在 `work/image/cg/`（`triage/`、`ocr.json`、`clean/`、`cache/`、`out/`、`compare/`、`layout.json`、`manifest.json`）。

# 导入准备

## 1. 盘点、批量 OCR 与规则建库

先按 `SKILL.md`「环境与设备」确认 Python 依赖与本地推理模型齐备。若「来源调查」尚未生成 `index.json`，先运行 `image.triageSources(sources, 'work/image/cg/triage')`，再对唯一页面运行 `image.ocrBatch`（自动竖列聚类并双采样字芯色与描边色）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const index = JSON.parse(await readFile('work/image/cg/triage/index.json', 'utf8'));
const uniqueFiles = index.files.filter((f) => f.duplicateOf === null);
const ocr = await image.ocrBatch(uniqueFiles, 'work/image/cg/ocr.json', {
  clusterColumns: true,
  maxEdge: 1280,
});
console.log(ocr.summary, ocr.colorPalette);
```

结合「原稿与条目」的「内容取舍」完成 4 项定性确认（OCR 仅作候选线索，译义、说话人与阅读顺序以原图为准）：

1. **低置信度与 0 检出页核查**：将 `lowConfidence` 项合批传入 `image.makeCropSheet(crops, 'work/image/cg/check-ocr.png', { scale: 2 })` 核对修正；对 0 检出页抽样拼图确认确为无正文页而非漏检。
2. **建立角色样式表（`styles`）**：对照 `colorPalette` 与局部图，为旁白与各说话人定义样式键（`font`: `"serif" | "sans" | "kai"`、`weight`、`color`、`stroke`、`outerStroke`、`glow`、`gradient`）。
3. **登记页级规则（`pageRules`）**：
   - **保护区（`protected`）**：将数值表固定区域记入 `[[x, y, w, h], ...]`。
   - **半透明叠层页（`compositeFrom` / `compositeOverlay`）**：如压在上一页之上的半透明旁白栏，记录父页 `relativePath` 与叠层 `{ box, fill, borderWidth?, borderColor? }`，避免直接在原叠层图上写字透出底层原文。
   - **同场景差分帧供图（`donors`）**：将同尺寸、同场景的候选帧记入 `donors`。同批去字时脚本会**自动扣除供图页自身的文字区**；若供图与当前页存在人物姿态变化或前景遮挡，改用规则对象 `{ path, excludeBoxes?, allowBoxes? }` 显式限定可用范围，防跨帧误搬前景。
4. **登记区域去字参数（`items[].erase`）**：CG 竖排对白默认配 `{ strategy: "auto", extendY: true, useTextMask: true }`（单次推理覆盖列尾延伸带并按笔画精炼，防漏擦破折号/收引号且保护背景纹样）；压暗旁白帧额外设 `allowLinearLuma: true`。

## 2. 落盘清单与封装提交

按 `SKILL.md`「CG 与 UI 载体与闭合清单」根据 `index.summary.uniqueBytes` 选定 `sourceMode`：

- **入工程**：准备 `stageDir`（`items.json` 经 `generic.read_generic_items(records)` 校验、`manifest.json` 设 `workflow: "cg"`、`README.md`；`embedded` 模式一并拷入 `originals/<relativePath>`，`external` 模式将本机原图根目录记入工程知识「本地路径」），调用 `await generic.pack(stageDir, 'work/image/cg/cg.generic')` 并按 `project-operation` 提交。
- **本地直出**：将 `manifest.json`（`sourceMode: "local"`）与待译 `items.json` 写入 `work/image/cg/`，跳过封包提交。

# 原稿与条目

## 内容取舍

导入建库前与审校阶段共用以下定性标准，严禁把所有原始 OCR 框无脑塞入 `items.json`：

|类别|处置|范围|
|---|---|---|
|应当翻译|入 `items.json` 翻译|角色对白、独白、旁白、有语义的手写小字与情绪词（如「盯」「湿透了」）、封面宣传语、章节标题与末页预告、推动剧情的招牌与纸条|
|原样保留（`passthrough`）|不擦不译，原字节直通|无实际语义的纯装饰艺术字拟声词、纯颜文字、纯装饰外文副题、水印与页码（混合页按区域判定，不得因一处装饰字跳过整页正文）|
|逐像素锁定|记入 `pageRules[rel].protected`|属性面板、状态栏与技能数值表中的数字、`HP`/`MP` 等固定字段|

## 术语与批量翻译

包内 `items.json` 的 `0` 基下标对应工程条目 `row_number`。先经 `glossary` 统一全组角色名、称号、技能名与剧情改名前后衔接（剧情明确改名的条目不得被全局统一抹平），再经 `batch_item_translation` 批量翻译并自然融入振假名旁注。

# 翻译后检查

- **无源语假名残留**：源语言为日文且目标语言非日文时，译文不得残留平假名或片假名。
- **跨列括号与标点**：同页跨列长对白须保证整页全角括号 `「」『』（）【】《》` 严格成对闭合；原文句末无句号时译文不强补句号。
- **竖排符号与分列**：省略号 `…`/`……`、破折号 `—`/`——` 与两位纵中横（`!?`、`00`）正常书写；需固定换列时显式插入 `\n`。

# 写回与验证

严格执行 `SKILL.md`「CG 与 UI 状态对齐与验收闭环」，按以下步骤完成 CG 写回与核验：

## 1. 两阶段安全去字与残字复扫

1. **安全去字**：对齐原图与工程状态后，对存在待擦区域的唯一页面批量调用 `image.eraseBatch(jobs, { cacheDir: 'work/image/cg/cache' })`（严禁全图盲跑文字蒙版）：
   - `strategy: "auto"` 按 `L1 安全 Donor → L2 透明 / 纯平 / Alpha 修补 → L3 限域 LaMa` 分级执行；规则单向渐变底显式传 `strategy: "gradient"`；
   - 缓存键已绑定模型权重指纹，切模型无需手动清缓存。
2. **残字复扫与放行判据**：调用 `image.auditResidual(cleanPages)` 重跑 OCR 复扫已擦区域邻域（每项 `{ clean, relativePath, erasedBoxes }`）：
   - 命中真残字或残破折号：微调 `box`／`maskThreshold` 补擦并复扫对应页；
   - 经局部核对确认为背景花纹、墙纸纹理或刻意保留的装饰拟声词：记录放行理由并结束复扫，不陷入死循环。

## 2. 3× 超采样排版、无损内存叠层与对比图

组装全量 `renderJobs`（重复图传 `copyFrom`，叠层子页传 `compositeFrom` 与 `compositeOverlay`；脚本自动按依赖拓扑排序，并对同批父页保留无损内存画布直至子页消费完毕，零二次 JPEG 压损）：

```js
import * as image from '@lg-skill/image/scripts/image.mjs';

const rendered = await image.renderStyled(renderJobs, {
  layoutOutput: 'work/image/cg/layout.json',
  jpegSubsampling: manifest.jpegSubsampling ?? 'preserve',
});
const compared = await image.buildCompare(comparePairs, 'work/image/cg/compare', {
  packSmall: false, // CG 默认单页左原右译；需双页合并预览时设 packSmall: true, smallEdge: 1000, maxPerSheet: 2
});
```

## 3. 硬门禁与分层目视核验

1. **0 Token 硬门禁全绿**：调用 `image.auditDelivery` 并断言 `passed === true`：

```js
const report = await image.auditDelivery({
  indexPath: 'work/image/cg/triage/index.json',
  outputDir: 'work/image/cg/out',
  layoutPath: 'work/image/cg/layout.json',
  deliveryMode: manifest.deliveryMode ?? 'full',
  jpegSubsampling: manifest.jpegSubsampling ?? 'preserve',
  paletteUpgraded: rendered.paletteUpgraded,
  protectedByPath,
  compareFiles: compared.files,
  checkResidualKana: sourceLanguage === 'ja' && targetLanguage !== 'ja',
});
```

2. **分层目视核验**：分批查看拼接对比图总览；对门禁告警页、LaMa 大面积补绘人物（五官/手部/精细纹样）与复杂封面，调用 `image.makeCropSheet(crops, path, { scale: 2 })`（传 `comparePath` 原/译局部并排对照）定点核验：
   - **硬缺陷（必须修或达 2 轮上限后回退原图）**：漏译正文、残字/残破折号、明显误擦五官或纹样、跨帧误搬别帧前景、字色融底不可读、半透明叠层透出原文、文字越界或碰撞、格式或通道模式损坏。
   - **软瑕疵（直接放行）**：可读前提下的细微字距/字重偏好、远景非主体背景的轻微 LaMa 平滑。

# 交付说明

- **交付物**：单语译图目录与双语对比图目录均仅含正式成品，不混入 `work/` 临时文件。
- **汇报要点**：单语目录与对比图目录路径；总页数、嵌字页数、无字直通页数与重复复用页数；`sourceMode`（`external` 时声明依赖本机原图目录、不支持跨机自包含恢复）；`auditDelivery` 与残字复扫结果；视觉返工轮次、LaMa 局部补绘边界与剩余限制（如有）。
