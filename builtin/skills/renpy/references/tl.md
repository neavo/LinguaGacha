# Ren’Py 独立 `tl` 语言包导出与接线指南

本指南用于 `generateFiles({ renpy: { mode: "tl" } })` 的完整流程：基线导出、语义接线、冲突与跳过复核、产物验收、交付与持续修补。

**目标**：在不修改原版游戏文件的前提下，优先以原生、轻量、可验证的路径覆盖高杠杆玩家可见译文，保持补丁清晰、隔离且可按实机反馈持续修补。

# 1. 生成基线与读取报告

1. 调用 `generateFiles({ renpy: { mode: "tl" } })`（用户要求保留原字体时追加 `font: "none"`），取得返回的 `renpy_tl_reports`。
   - 原稿文件清单占用目标语言目录，或已分析脚本已定义同名语言时，后端会拒绝生成。
2. 后端在暂存目录 `<output_dir>/game/` 生成明文 UTF-8 基线：
   - 标准对白块：`game/tl/<language>/<原脚本镜像>.rpy`（`.rpym` 保留为 `.rpym.rpy`）。
   - 字符串表：`game/tl/<language>/zz_lg_strings.rpy`，包含全部标准 `menu`、`display`、`paragraph`、`string`、`common`、`renpy.say` 译文，并将全部已译静态 `code`（`write_mode: "text"`）预置入表（标准来源同键优先于 `code`）。
   - 启动引导：`game/zz_lg_language.rpy`（仅首次启动设置 `_preferences.language`）。
   - 字体资源：启用默认字体时附带 `game/tl/<language>/fonts/` 与 `game/tl/<language>/zz_lg_font.rpy`。
3. 逐资产读取 `report_path` 指向的工作区报告 `renpy_tl_report.json`（不进入交付目录）：

|字段|含义|用途|
|---|---|---|
|`engine_version`、`python_major`|引擎版本与 Python 代际|判断 `!ti` 可用性（`6.99` 不支持 `!i`）及 Py2/Py3 语法兼容|
|`stats`|基线对白块、字符串总数、已并入 `code` 条数、冲突、待接线与跳过统计|评估整体规模与缺口分布|
|`wiring_groups`|按 `(kind, pattern)` 聚合、按频次降序的接线地图，含 `in_strings`、代表 `samples` 与涉及 `files`|确定高杠杆接线入口|
|`conflicts`|同键多译清单（含标准来源与静态 `code` 之间的跨来源异译），记录保底选中的 `selected` 及全部候选|复核共用译文是否合理|
|`skipped_say`|无法自动生成翻译块的对白（`missing_identifier` / `unrenderable_block`）|核实是否改走字符串表或保留原文|
|`source_items`|已译动态 `f-string` 源码片段明细（`in_strings: false`）|筛选玩家可见文本做定点处理|

解读 `wiring_groups` 时注意两类不可直通信号：

- `kind` 为 `display_bypassed`（如 `%` 格式化、`add_history`），以及 `pattern` 带 `(%)`（消费前先做 `%` 格式化）或 `(+)`（参与 `+` 等二元拼接，仅为完整显示文本的片段）的分组，运行时都不会原样命中标准字符串表，**不得判为直通**。
- 定位原稿上下文时，按条目的 `file` 与 `line`（原始行号）在 `sources/<file_path>/<file>.reference.json` 中以 `source_line` 对齐，再按其 `line` 读取对应 `.reference.rpy`。

# 2. 按优先级完成语义接线

按 `wiring_groups` 频次从高到低逐组追踪显示消费代码，以最原生、最轻量的手法接通译文。

> **复用原则**：静态 `code` 与 `display_bypassed` 的译文已经以明文 UTF-8 预置在 `zz_lg_strings.rpy`（`in_strings: true`）。接线时直接调用 `renpy.translate_string()` 或使用插值标志 `!t` / `!ti`，**不要把大批译文抄写成 Python 字典，也不要在补丁里堆砌上百条硬编码模板匹配表**。

|优先级|手法|引擎支持|适用场景与做法|
|---|---|---|---|
|1|核实原样直通|`6.99 ~ 8.6`|从调用点一路追到显示端，确认参数未经 `%`、`+` 等加工即送入 `text`、`textbutton` 或 `Tooltip`，且显示端未设 `substitute False`（例如 `tt.Action("…")` 经 `text tt.value` 显示）。满足全部条件时由 `zz_lg_strings.rpy` 自动生效，无需补丁代码|
|2|外层译文加 `[var!t]` 或 `[var!ti]`|`!t`：`6.99 ~ 8.6`；`!ti`：`7.x ~ 8.x`（`6.99` 不支持 `!i`）|变量或对象属性赋值后经 `[var]` 插值进入对白、菜单或界面文本（如 `$ custom1 = "…"`、`pagename`、`[Char.full_name]`、短信 `[T.message!i]`）。直接在**暂存目录**对应 `.rpy` 译文中改为 `[var!t]`；若译文内含嵌套插值且引擎为 `7.x+`，改为 `[var!ti]`。不修改 `.lg` 数据库，避免污染文本保护|
|3|`translate <language> python:` 原生钩子|`6.99 ~ 8.6`|全局配置与只读静态数据表（如 `config.name`、`config.window_title`、成就标题表 `cheevo_dict`）。在 `translate <language> python:` 中仅更新显示字段，随语言切换自动生效|
|4|薄函数包装与定点 `screen` 覆写|`6.99 ~ 8.6`（视游戏代码而定）|绕过字符串表的自定义显示函数（如 `s_notify`、`receive_text`、`send_text`）、`substitute False` 的历史记录入口（`ADVCharacter.add_history`）、提前 `%` 格式化的共用通知入口、界面 `+` 拼接，以及确认面向玩家的可见 `source_items`（如可见 `tooltip = f"…"`；内部报错、日志与路径类 `f-string` 直接跳过）。在 `init 999 python:` 中包装共用出口，仅在目标语言下对显示参数查表；少量高频固定前缀 `%` 模板可先整串查表，未命中再拆解前缀并查表拼接；必要时做最小范围的 `screen` 覆写|

# 3. 复核冲突与跳过项

- **`conflicts`**：后端已将 `selected`（标准来源优先，同来源取最高频）写入基线。逐项核对 `selected` 是否适合各位置共用：
  - 需更换共用译文时，直接在暂存目录对应 `.rpy` 修改并保持键唯一。
  - 同一原文在不同显示位置必须保留不同译法时，仅在能定位到独立显示入口时做定点处理，否则维持主译文并说明取舍。
- **`skipped_say`**：
  - `missing_identifier`（单槽旧脚本缺 ID）与 `unrenderable_block`（含无法安全回放的子块语句）**严禁猜测翻译 ID**。
  - 核实运行时是否会经字符串表生效；无法生效的保留原文，在交付时列出位置。

# 4. 补丁红线与验收标准

## 补丁红线

1. **统一文件与产品标记**：所有手工接线代码集中写入 `game/tl/<language>/zz_lg_extra.rpy`。任何新建或修改的 `.rpy` 首行必须保留 `# LinguaGacha RenPy generated v1`（重导入时宿主凭此排除生成物）。
2. **语言隔离与签名完整**：
   - `init 999 python:` 中的包装函数必须校验 `_preferences.language == "<language>"`，切回原语言时恢复原行为。
   - 保留原函数引用、完整参数签名（`*args, **kwargs`）与返回值；Python 2（`python_major: 2`）禁用 f-string 等 Py3 语法，非 ASCII 字面量加 `u` 前缀。
   - 严禁修改参与 `==`、`!=`、`in` 或字典键查找的程序值，只翻译显示出口。
3. **禁止静默吞错与盲猜挂载点**：
   - 严禁用宽泛 `try/except: pass` 吞掉包装安装期的属性或导入异常，避免接线失效却无声通过。
   - 历史记录方法属于类 `ADVCharacter.add_history`，`Character` 是工厂函数而非类。对其他不确定的引擎内部类或签名，优先核对原稿或用户提供的本机游戏目录；仍无法确认时宁可不挂载并如实披露。
4. **禁止用 `config.replace_text` 做翻译兜底**：
   - 该回调在 `Text.tokenize()` 拆掉文本标签之后才按纯文本片段调用，含标签的整句映射不会命中，且跨版本触发前提不同（`6.99` 仅在 `config.custom_text_tags` 非空时调用），返回值不当还会破坏全游戏文字显示。一律改用第 2 节的正规显示端接线。

## 验收标准

交付前用脚本完成以下两层核对，**不得仅凭语法通过或译文已入表就宣称覆盖**：

|核对层次|必须核验的内容|
|---|---|
|文件与语法自检|全部新增与修改的 `.rpy` 首行含产品标记；引号、转义、缩进与 Python 语法无误；`zz_lg_strings.rpy` 中所有 `old` 键全局唯一；`!t` / `!ti` 未误用在 `6.99` 或非插值字面量；交付目录仅含 `<output_dir>/game/`，无 `.reference` 或 `renpy_tl_report.json` 混入|
|代表位置闭环核对|对每一类声称生效的路径，至少抽取 1 个代表位置验证：<br>1. **直通类**：确认从调用点到显示端无 `%`、`+` 等加工，且未设 `substitute False`。<br>2. **接线类**：确认挂载对象与签名有效；推演运行时实际进入查表的字符串（含标点、空格与标签），核实该精确 `old` 键存在于 `zz_lg_strings.rpy` 且对应预期译文。<br>3. **可见 `source_items` 与未覆盖项**：逐类确认已接通或保留原文的具体原因，不得笼统归为「动态源码跳过」或夸大覆盖范围|

# 5. 字体与交付说明

- **字体部署**：内置字体放在 `game/tl/<language>/fonts/`，由 `game/tl/<language>/zz_lg_font.rpy` 在 `init 999 python hide` 登记 `config.font_replacement_map` 并设置 `translate <language> style default`；`CJK` 同时在 `translate <language> python` 中将 `western` 改为 `unicode` 断行。字体映射在启动时登记，切回原语言后同名字体可能保持替换，断行随语言切换恢复。
- **安装与卸载**：
  - 安装：将 `game/` 复制合并至原版游戏根目录（与可执行文件同级）。
  - 卸载：删除新增的 `game/tl/<language>/`、`game/zz_lg_language.rpy` 及游戏运行生成的对应 `.rpyc`。
  - 启动引导只在首次启动时设置语言偏好；若游戏强制指定语言，以游戏内语言设置为准。
- **交付汇报**：除 `SKILL.md` 的通用交付项外，按以下四项简明交代，并明确区分「静态核对通过」与「待实机验证」：
  1. 自动基线统计（对白块、字符串数、冲突复核结果、字体状态）；
  2. 本次完成的语义接线（处理的模块/模式、采用的手法及代表位置核对结论）；
  3. 仍保留原文的范围与位置（未接通的可见 `source_items`、跳过对白、未覆盖的动态路径及刻意保留的程序值）；
  4. 提示用户：接线基于静态代码分析，实机游玩若发现漏翻、误译或异常，提供截图及触发位置即可定点修补。

# 6. 实机反馈与持续修补

用户通过截图或原文指出游戏中仍有漏翻、误译或显示异常时，按以下闭环定点处理：

1. **按原文与触发画面归因**：结合工程条目快照与原稿投影，先把问题归入三类之一，再决定改动位置：

|现象归因|判断依据|处理方式|
|---|---|---|
|无工程条目|文字来自外部数据文件、自定义语句或原稿未提取位置|能定位显示出口时在 `zz_lg_extra.rpy` 定点补位，或按 `SKILL.md`「来源调查」增补处理|
|已有条目但未译或译法不当|条目仍为 `RULE_SKIPPED` / 未译，或同键冲突选用了不合适的译文|确认非程序值后提交条目修改并重新导出，或调整暂存字符串表|
|已有译文但显示端未接通|译文已在表但未生效（挂错对象、查表键含标点/标签不匹配、漏查 `%`/`+` 加工或 `substitute False`）|沿原稿追到共用显示出口，修补 `zz_lg_extra.rpy` 或外层译文的 `!t` / `!ti` 标志|

2. **共用路径复核**：修补后按第 4 节对同一显示路径的代表位置重新走通闭环，核实一次修补已同步覆盖同路径下的同类文本。
3. **沉淀工程知识**：重新调用 `generateFiles({ renpy: { mode: "tl" } })` 会重建暂存基线，将已验证的定点接线入口与关键结论精简记入 `project-knowledge.md`（不贴大段代码），避免后续重导丢失经验。
