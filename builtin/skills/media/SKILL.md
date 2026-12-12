---
name: media
description: 翻译、审校、分析、修改独立音视频、用户指定音视频或 .media 资产前必须加载
---

本技能用于识别和核对音视频原文、制作字幕，以及为纯音频生成双语成片。

阶段例外：已进入对话上下文的条目（画面文字、通读修正的对白、补查采纳的对白）在导入准备中一并翻译，见「识别时翻译」。

全局约束：

- **对白**：先用本地 ASR 识别，让字幕贴合实际说话时间。无法核实的区间经用户确认后交给音视频子模型补查，不猜写台词。
- **画面文字**：由本地检测定位，再看图识别。单独保留观众需要读懂的文字。
- **查看画面**：禁止自行切分画面或局部缩放。图集看不清时查看现成的 `text/<id>.jpg` 或按 `at` 截取完整视频帧，仍看不清则记录为未决。

# 来源调查

- **适用范围**：处理独立音视频、已有 `.media` 资产，以及用户按 `project-operation` 明确指定的游戏音视频（不扫描游戏其余媒体）。已有 `.media` 资产直接按「原稿与条目」复核或维护，无需重复准备。
- **流信息与分支**：原始音视频按「环境与设备」准备依赖后，调用 `media.inspect(来源)` 检查流信息并区分分支（不按扩展名判断，含封面图片的音频仍属纯音频）：

|分支|判断条件|识别范围|交付成果|
|---|---|---|---|
|视频|`video !== null`|对白与画面文字|译文 ASS、双语 ASS|
|纯音频|`video === null`|仅对白，跳过所有画面步骤|译文 ASS、双语 ASS、烧录双语字幕的 MP4|

- **文本字幕流**：存在时先向用户确认是否改为直接提取字幕（推荐优先直接提取，避免耗时本地识别）；确认后用 `media.ffmpeg(args)` 导出并按 `project-operation` 导入。
- **多条音轨**：存在时列出各音轨的索引、语言与声道信息，请用户选择目标音轨；`track` 为 `inspect` 返回 `audio` 中从 `0` 开始的索引。
- **原文语言**：有音轨时支持中、英、日、韩、阿、德、法、波、西、意、葡、越（12 语种）及 `ALL` 自动识别；其他语言会使 `prepare` 报错，直接告知用户不支持该语言的对白识别。

# 导入准备

## 环境与设备

常规入口统一从 `read_skill` 返回的 `base_url` 动态导入同包脚本（`scripts/media.mjs`、`scripts/recognize.mjs`）。任何阶段首次执行前，先在独立调用中核对共享依赖缺口；需要识别或检测时同步核对模型缺口（纯音频成片不需要识别模型）：

```js
import { npm } from '@lg/npm';
import { uv } from '@lg/uv';

const media = await import(new URL('scripts/media.mjs', base_url).href);
console.log({
  missingNpm: npm.missing(media.NPM_DEPENDENCIES),
  missingPip: uv.missing(media.PIP_DEPENDENCIES),
  missingModels: media.missing_models(), // 仅识别或检测时需要
});
```

1. **跳过或告知**：全部为空时直接进入后续步骤；存在缺口时先告知用户（首次准备识别模型说明下载量约 500 MB，后续可复用；仅依赖缺口说明将按清单更新共享依赖）。
2. **按缺口补齐**：在独立调用中仅补齐存在缺口的项（忽略 npm 拦截 `onnxruntime-node` 安装脚本的警告，不要批准；`media.prepare_models()` 在共享 `models` 租约内下载、校验并支持断点续传）：
   - npm：`await npm.run(['install', '--save-exact', ...missingNpm])`
   - Python：`await uv.run(['add', ...missingPip])`
   - 模型：`await media.prepare_models()`（仅识别或检测时需要）
3. **流信息调查**：安装或升级依赖后，在**下一次** `workspace_run` 调用中再执行 `media.inspect(来源)`，按「来源调查」处理字幕流与音轨。

### 设备降级与重跑

任务开始时令 `device = 'gpu'`，`prepare`、`scan`、`refine` 必须显式传入 `device`，对白识别始终在 CPU 运行且不占用 GPU 租约，视频画面检测与时间校准使用 GPU 并在内部申请共享 `gpu` 租约（不可重入，调用方不要重复申请）：

- **租约排队**：多个工程并发使用 GPU 时会排队等待共享租约，期间可能较久无输出。排队等待或超时不属于脚本卡死，也不属于 `DeviceFailure`，不得因此降级。
- **GPU 降级**：仅首次真实捕获 `media.DeviceFailure` 时执行降级：
  1. 告知用户「GPU 加速不可用，本次任务已切换至 CPU 模式，处理速度会比较慢」。
  2. 改令 `device = 'cpu'`，用相同工作目录与参数重跑失败步骤（`prepare` 已完成的一支会自动复用）。
  3. 本次任务后续统一使用 CPU，不再重复提醒。
- **并行双败**：`prepare` 两支同时失败会抛出 `AggregateError`，仅当 `errors` 全为 `DeviceFailure` 时才降级重跑。
- **其他错误**：模型、输入、环境与资源关闭错误按原错误处理；CPU 失败时直接报告原因，不切回 GPU。

|重跑场景|调用方式|说明|
|---|---|---|
|重跑对白 / 画面|`media.prepare(来源, 工作目录, { track, language, device, rerun: ['speech'] \| ['text'] })`|省略 `rerun` 复用已有结果，保留已有 `items.json`|
|重建画面检测|`media.scan(工作目录, { device })`|仅视频，重建裁图与 `text`，新区间编号可能变化|
|重算画面时间|`media.refine(工作目录, 行号数组, { device })`|仅视频，校准指定 `screen` 行|

## 本地识别

调用 `media.prepare(来源, 工作目录, { track, language, device })`，`language` 取 `project_meta.json` 的 `source_language`：

- 本地对白识别与画面检测并行执行，不请求付费模型，长视频或 4K 画面耗时数分钟，开始前告知用户。
- 中断后用相同参数续跑，已完成分支自动复用。
- 缺少 `items.json` 时自动将 `asr` 转为 `dialogue`；已有 `items.json` 原样保留（含空数组）。`asr` 为 `[]` 时如实告知用户，不编造条目。

## 对白核对

视频与纯音频共用。无音轨时（`speech === null`）跳过对白核对与补查。

1. 通读 `asr`，留意近音误字、片假名专名与断句。
2. 修正对白：拆合句按 `asr[].tokens` 取切点并贴合人声区间；逐行结合上下文修改，不做全量正则替换；视频结合硬字幕作第二证据。
3. 调用 `recognize.check(工作目录)` 查看线索，直到线索均有解释或无新证据可用。
4. 汇总仍无法核实的区间，打包前按「对白补查」提议。包括 `asr` 为空且无法排除对白的 `uncovered` 区间，以及文意不通、凭现有证据无法修正的片段。

|`recognize.check()` 字段|含义与排查重点|
|---|---|
|`invalid_rows`|结构或时间不合法的行号，打包前必须修正|
|`uncovered`|人声区间中至少 1 秒未被 `dialogue` 覆盖的 `{ start, end, asr }`；`asr` 非空多为漏句或偏移，为空可能是歌唱、喊叫、嘈杂重叠或非对白声音|
|`unsupported`|时间范围内无人声的 `dialogue` 行号，可能来自臆造、时间错位或 VAD 漏检短句|

核对约束：

- 优先依据 `speech`、`asr` 与 `recognize.check()`；静音或音量检测仅作辅助定位，能量高低不能证明是否存在对白。
- 留意本地 ASR 局限：近音误字、片假名专名、数字按读音规范化、多人嘈杂漏句、VAD 漏短句、5.1/7.1 只听中置声道、不区分说话人。
- 只在 ASR、硬字幕和画面已有读法中纠正明显同音误字；不为消告警拉长字幕（多人同时说话允许重叠）。
- `items.json` 下标即 `row_number`，只调时间或样式时保持原文与顺序，避免破坏译文继承。
- 修正对白时，已进入对话上下文的条目按「识别时翻译」形成译文并暂存。

## 画面文字识别

仅视频执行，纯音频跳过：

1. 调用 `media.sheets(工作目录)` 生成图集，返回 `[{ file, ids }]`；按每批最多 10 张用 `await Promise.all(batch.map(({ file }) => ws.emitImage(file)))` 并发查看，逐区间判断并按「识别时翻译」形成译文。
2. 写好 `screen` 后，调用 `media.refine(工作目录, 行号数组, { device })` 校准起止时间（窗口为原边界前后各 1 秒，明显偏离先改时间再校准），结果写回 `items.json`；`unresolved` 保留原时间，需结合原视频核对。

判断范围涵盖标题、字幕卡、招牌、名片、文稿、新闻横幅，以及动态漫画的气泡、旁白、内心独白、拟声词和拟态词；竖排、倾斜、装饰字体与高瘦文字框同样判断：

|观察到的内容|处理方式|
|---|---|
|可辨认且承载信息的画面文字|写成 `screen`，`box` 取自区间，时间先用区间起止|
|对白硬字幕，或与同段实际对白完全对应的气泡|作对白第二证据修正 `dialogue`，不另写 `screen`；断行可参考它，时间以 ASR 为准|
|气泡含未说出部分，或属独立叙述|保留独立 `screen`，附近有声音不是去掉的理由|
|画面与配音表达不完全一致|按实际信息分别判断，不只凭相似词或时间重叠去重|
|拟声词、拟态词|画面即证据，无声音也写 `screen`；有声音无字时不臆造|
|台标、水印、无意义背景字、纯装饰图形、无字动作线、误检|忽略|

看图与截帧要点：

- 按语言、气泡和版面确定阅读顺序；检测编号只用于定位，OCR 只用于区间划分，原文以裁图为准，误检直接跳过。
- 结合前后帧核对换字与跨区间合并；相同文字的不同出现（如同一帧两处「ドン」）不只凭字符串去重。
- 截完整帧时用 `media.ffmpeg()` 从 `media.locate(工作目录)` 返回的原文件取帧；放弃时记录位置和原因，不拼凑。
- 1 fps 检测可能漏掉短于 1 秒的文字，出现快闪、转场或叙事缺线索时局部截帧补查，不逐帧遍历全片。
- 无法看图时停止看图并告知用户画面文字未识别；对白与避让不受影响。
- 日本综艺テロップ常为强调或概括，按 `screen` 判断而不替换对白；官方硬字幕也可能是精简版；译文语言的硬字幕不写入 `message`，渲染时仍会自动避开。
- 区间起止约有 1 秒误差；仅出现在硬字幕中的对白先用区间时间，再对齐到最近人声区间边界。

## 对白补查

只补查有音轨且本地无法核实的区间。补查可能产生模型费用，发起请求前须先取得用户确认。

1. **整理区间**：外延到句子边界，合并相近区间，每段不超过 210 秒；`ranges` 用整片秒数表示，格式为 `[{ start, end }]`。
2. **确定提交形态**：
   - 默认省略 `format`（即 `format: "auto"`），按原素材形态提交：视频生成 1 fps MP4，纯音频生成单声道 MP3。
   - 若系统提示的「音视频模型提示」要求纯音频优先封装黑帧视频，则纯音频补查显式传入 `format: "video"`（生成 1 fps 黑帧 MP4）。
3. **确认范围**：在正文逐段列出时间范围、原因与预计请求次数；按视频提交时，一并说明若服务端拒收视频将改发同段音轨重试一次。用简短选项请用户确认，未获确认的区间保留为未决。
4. **提交并核对批次**：
   - 调用 `recognize.request(工作目录, { prompt, ranges })`（需要时传 `format`），再将 `request_file` 交给 `batch_llm_request({ model_usage: "media", request_file })`。
   - 批次结束后，按回执摘要中的 `result_file` 打开结果索引，读取同目录的逐项结果（含 `status`、`error` 与 `response.text`），再按「回退与停止」决定下一步。

### 回退与停止

|批次情形|判断条件|后续动作|
|---|---|---|
|视频被拒收|本次按视频（MP4）提交，批次完成（`status === "done"`、`succeeded === 0`、`unfinished === 0`），且每项 `error` 均明确表明服务端拒收视频输入（如不支持 `input_video`；仅凭 HTTP 状态码不判定）|沿用同一 `prompt` 与已确认的 `ranges`，改传 `format: "audio"` 重新生成单声道 MP3 请求并提交一次 `batch_llm_request`（只回退一次，无需再次确认）|
|音频被拒收或媒体丢失|本次按音频（MP3）提交且全部因拒收音频失败，或任一成功项的 `response.text` 回复「未收到媒体附件」|立即停止补查，告知用户当前音视频子模型或通道无法接收相应媒体，保留未决区间|
|用户停止批次|`status === "stopped"`|保留已有结果；本轮不再发起批量请求|
|其余失败或部分成功|已有成功项、超时、限流 `429`、`5xx`、内容拒绝、空输出或截断|**不回退**；先审阅已有结果，确需重试未解决区间须先征得用户确认|

### 审阅与采纳

1. 调用 `recognize.read(工作目录, result_file)` 将相对时间换算为整片时间；按返回的行数、异常行数与失败区间核对 `candidate`，必要时查看逐项 `response.text`。
2. `succeeded` 只表示调用完成。逐段核对对白、完整性与时间边界（纯音频补黑帧视频留意超出音轨的尾段）；空输出、截断或无法核实的区间保留原文，不传给 `apply`。
3. 仅将采纳的区间传给 `recognize.apply(工作目录, candidate, 采纳区间)`，替换区间内的 `dialogue`（`screen` 不变），并按「识别时翻译」暂存译文。
4. 记录未决区间及原因；审阅完成后只清理本次尝试目录中的诊断材料，保留其他批次证据。

### 补查提示词

用 `project_meta.json` 的 `source_language` 填入原文语言。对白按逐行 JSON 输出供 `recognize.read` 解析；需区分说话人时可要求附加字符串字段 `name`。

```text
转写这段媒体中实际说出的对白。语言：{原文语言}。

- 未收到媒体附件时，只回复「未收到媒体附件」。
- 能听取音轨但没有人声时，留空。
- 有对白时，按开始时间排序，每句输出一行 JSON，不加代码块或说明。

格式示例：
{"start":0.25,"end":1.80,"kind":"dialogue","message":"原文"}

start 和 end 从本段开头起算，单位为秒，保留两位小数。
长句按自然停顿拆分，每行尽量不超过 7 秒和 30 字。
忠实保留否定、数字和人名。听不清的部分写 [?]，不总结、不润色、不补写。
```

## 识别时翻译

已进入对话上下文的条目直接形成译文。用户只要求导入或识别时也一并翻译，明确要求不翻译或只留原文时除外，无需另行询问。

- 形成译文前加载 `writing-guide`，按 `translation` 的「术语表」读取适用术语，目标语言取 `project_meta.json` 的 `target_language`。
- 译文须覆盖该行完整原文；修正到 `dialogue` 的气泡或硬字幕，仅当译文覆盖整句对白时才写入。
- 拟声词、拟态词按语境翻译，仅需稳定复用的特定表达按 `glossary` 入术语表。

## 封包、导入与更新

调用 `media.pack(工作目录, 'work/media/<原文件主名>.media')` 校验并打包（保留数组顺序）。首次导入按 `project-operation` 新增，重新处理按「更新文件」提交并继承译文，核对打包记录数与回执条目数。

有识别时译文时，待原文定稿后按最终行号写入 `translations.json`（每项 `{ row, message, dst }`），导入后写入工程：

1. 按回执实际 `file_path` 和 `row_number` 从最新快照找条目，核对 `src === message`。
2. 用当前 `item_id` 和 `fp`，按 `<workspace_contract>` 向 `ws.contract.changes.items.updates.path` 提交 `dst`（原译相同照常提交）。
3. 核对回执与最新快照，确认已识别、已写入、未决和失败条数；原文与译文均入库后才确认双语导入。
4. 需继续翻译时，将本资产最新快照中 `NONE` 的剩余条目作为限定目标交由 `translation`。

恢复与继承：

- 译文提交失败或 `fp` 失效时保留资产与 `translations.json`，重读快照续做未写入行（原文已变的行重新判断对应关系，不按旧行号覆盖）。
- `translations.json` 丢失时从原稿和原文件重建证据，不批量覆盖已继承或用户修订的译文。

# 原稿与条目

## 资产包与工作目录

`.media` 为 ZIP 容器，保存识别证据与字幕原文，不含原文件；时间均为整片秒数（零点与音频一致）。生成字幕只需包，生成成片还需原文件。

|包成员|说明|
|---|---|
|`media.json`|原文件身份 `source`、对白证据 `speech`/`asr`、视频 1 fps 画面文字区间 `text`；`pack` 只接受全部分支已结算的正式清单|
|`items.json`|`dialogue` 或 `screen` 记录（数组下标即 `row_number`），正文非空且时间在时长内；`screen` 仅视频可用，可带归一化 `box`|
|`render.mjs`|可选，用户要求固定的定制渲染脚本|

工作目录 `work/media/<资产名>/` 内不打包的临时材料：`translations.json`、`text/<id>.jpg`、`sheets/`、`recognition/`。

## 脚本入口与自定义覆盖

|脚本|公开入口|用途|
|---|---|---|
|`scripts/media.mjs`|`NPM_DEPENDENCIES`、`PIP_DEPENDENCIES`|固定版本依赖清单|
||`missing_models`、`prepare_models`|检查与准备识别模型|
||`describe_package`、`unpack`|获取当前包字段声明，安全展开旧包|
||`inspect`、`ffmpeg`|读取媒体信息，执行截帧、提取字幕等 FFmpeg 操作|
||`prepare`、`scan`、`sheets`、`refine`|本地识别对白与画面文字、拼图集、校准时间|
||`locate`、`relink`、`pack`|找回或重连原文件，校验并打包|
|`scripts/recognize.mjs`|`check`、`request`、`read`、`apply`|对白核对与补查|
|`scripts/render.mjs`|`render`|默认 ASS 渲染|
|`scripts/visualize.mjs`|`visualize`|仅纯音频：用双语 ASS 生成可视化 MP4|

- **调用边界**：常规音视频操作统一从本技能 `scripts/media.mjs` 导入，纯音频可视化成片从 `scripts/visualize.mjs` 导入；`@lg/media` 仅提供包契约校验与 `describe_package()`。
- **自定义覆盖**：覆盖 `media` 技能时，须将同包全部 `.mjs`、`.py` 脚本与背景资源 `assets/audio-background.webp` 一并包含在技能目录内；成片分辨率由背景图、字幕样式与该包 `visualize.py` 共同约定。
- **FFmpeg 兜底**：优先使用业务入口；确需直接调用时使用 `media.ffmpeg(args)`（内置脚本自动添加 `-hide_banner` 和 `-nostdin`）。诊断输出先筛选再控长，大输出写入文件：

```js
const diagnostic = await media.ffmpeg(args);
console.log(diagnostic.split(/\r?\n/u).filter((line) => line.includes('silence_')).join('\n'));
```

## 复核与维护

- **复核已导入资产**：从 `sources/<file_path>/` 复制到新工作目录；视频不含裁图，沿用 `device` 调用 `media.scan(工作目录, { device })` 重建（新区间编号与框仅本次有效）。
- **重连原文件**：`media.locate(工作目录)` 报错时，按系统指令「本机来源」请用户提供新路径（不自行搜同名文件），拿到后调用 `media.relink(工作目录, 新路径)` 核对时长、画面尺寸与音轨并更新 `source`；已导入资产须重新打包并按「更新文件」提交。
- **旧包归一化**：`media.unpack(来源, 新工作目录)` 后用 `media.describe_package()` 对照字段重建 `media.json` 与 `items.json` 再 `media.pack()`；无法可靠恢复的字段保留未决，不猜默认值。

# 写回与验证

## 字幕渲染

调用 `generateFiles()` 后，从 `scripts/render.mjs` 导入 `render({ source, input, translated, bilingual })` 写出与原文件同主名的 ASS，先暂存到 `work/`：`source` 为 `sources/` 中的包目录，`input` 为 `<writeback.input_path>/<file_path>/items.json`，`translated` 与 `bilingual` 为输出路径。

- 包内有 `render.mjs` 时先读取检查源码再改用；字幕只来自写回输入，不从 `asr` 或旧 `translations.json` 重建，未翻译条目如实呈现。
- **视频默认排版**：白字、黑描边、零投影；对白底部居中（双语原文在前）；带 `box` 的画面文字优先在原文框下方避让，其次上方，均无空位时优先可见；无 `box` 的画面文字顶部居中。
- **纯音频默认排版**：按 1920×1080 排版，深色字底部居中，双语译文在上、原文在下（原文字号较小），原译相同只显示一份；长句按画面宽度换行并整体上移不重叠。
- **定制样式**：复制 `render.mjs` 到 `work/` 修改（保持导出签名不变）；需固定时放入工作目录重打包并按「更新文件」提交。

## 音频双语成片

纯音频在两份 ASS 通过「产物验证」后，默认再生成双语 MP4（独立于工程和 ASS，失败只需重跑本步）：

```js
const { visualize } = await import(new URL('scripts/visualize.mjs', base_url).href);
const result = await visualize({
  source: 包目录,
  bilingual: 双语ASS,
  fonts: ws.fontsDirectory,
  output: 'work/media/<原文件主名>.mp4',
});
```

- `source` 为含 `media.json` 的包目录或工作目录。
- 长音频开始前告知耗时，多个资产依次串行生成。
- 原文件缺失时在工作目录副本中 `relink` 后重跑，仍无法取得则先交付两份 ASS 并说明；无对白纯音乐也可生成（字幕为空）。

# 交付说明

- **交付位置**：保留资产相对路径。单语目录放译文 ASS，双语目录放双语 ASS。纯音频生成的双语 MP4 也放在双语目录。文件生成成功后无需再次验证内容。
- **播放提示**：将字幕与原视频放在同一目录，保持文件主名一致。双语 MP4 已烧录字幕，播放时关闭外挂字幕以免叠字。
- **识别与核对**：说明实际采用的识别来源和核对范围；使用本地 ASR 时注明未区分说话人；若视频素材改发音轨补查，列出对应区间并注明无画面辅助。
- **限制与未决项**：说明影响使用的变化（如音轨转为 AAC）、未决区间和未完成项。建议用户播放抽查并提供问题时间点。
