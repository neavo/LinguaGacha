# Ren’Py 独立 `tl` 语言包导出与接线指南

本指南用于 `generateFiles({ renpy: { mode: "tl" } })` 的完整写回、语义接线、自检与交付。

**目标**：在不修改原版游戏文件的前提下，像经验丰富的人工汉化一样，依托原稿上下文尽可能 100% 覆盖全部玩家可见译文，并保持补丁清晰、隔离、可按实机反馈持续修补。

# 1. 生成基线与读取情报

1. 调用 `generateFiles({ renpy: { mode: "tl" } })`（用户要求保留原字体时追加 `font: "none"`），取得返回的 `renpy_tl_reports`。
   - 原稿文件清单占用目标语言目录或已分析脚本定义了同名语言时，后端会拒绝生成。
2. 后端已在暂存目录 `<output_dir>/game/` 生成明文 UTF-8 基线：
   - 标准对白块：`game/tl/<language>/<原脚本镜像>.rpy`（`.rpym` 保留为 `.rpym.rpy`）。
   - 字符串表：`game/tl/<language>/zz_lg_strings.rpy`，已包含全部标准 `menu` / `display` / `paragraph` / `string` / `common` / `renpy.say` 译文，**并将全部已译静态 `code`（`write_mode: "text"`）预置入表**（标准来源同键优先于 `code`）。
   - 启动引导：`game/zz_lg_language.rpy`（仅首次启动设置 `_preferences.language`）。
   - 字体资源：启用默认字体时附带 `game/tl/<language>/fonts/` 与 `game/tl/<language>/zz_lg_font.rpy`。
3. 逐资产读取 `report_path` 指向的工作区报告 `renpy_tl_report.json`（不进入交付目录）：

|字段|含义|用途|
|---|---|---|
|`engine_version` / `python_major`|引擎版本与 Python 代际|决定 `!ti` 可用性（`6.99` 不支持 `!i`）与 Py2/Py3 语法兼容|
|`stats`|基线对白块、字符串总数、已并入 `code` 条数、冲突、待接线与跳过统计|评估全盘规模|
|`wiring_groups`|按 `(kind, pattern)` 聚合、按频次降序的接线地图，含 `in_strings`、代表 `samples` 与涉及 `files`|确定高杠杆接线入口|
|`conflicts`|同键多译清单，含后端默认按高频保底选中的 `selected` 及全部候选|复核默认译文是否合理|
|`skipped_say`|无法自动生成翻译块的对白（`missing_identifier` / `unrenderable_block`）|确认是否可改走字符串表或保留原文|
|`source_items`|已译动态 `f-string` 源码片段明细（`in_strings: false`）|筛选面向玩家的可见文本做精准补位|

定位原稿上下文时，按条目的 `file` 与 `line`（原始行号）在 `sources/<file_path>/<file>.reference.json` 中用 `source_line` 对齐，再按其 `line` 读取对应 `.reference.rpy`。

# 2. 按优先级完成语义接线

按 `wiring_groups` 频次从高到低逐组调查消费代码，以最原生、最轻量的手法接通译文。

> **核心原则**：静态 `code` 与 `display_bypassed` 的译文已经以明文 UTF-8 预置在 `zz_lg_strings.rpy` 中（`in_strings: true`）。接线时直接复用引擎的 `renpy.translate_string()` 或插值标志 `!t`/`!ti`，**不要把大批译文重复抄写成 Python 字典**。

|优先级|手法|引擎支持|适用场景与做法|
|---|---|---|---|
|1|核实已直通字符串表|`6.99 ~ 8.6`|读取消费点确认文本直接送入 `text` / `textbutton` / `Tooltip`（且未设 `substitute False`），例如 `tt.Action("…")` 经 `text tt.value` 显示。此类条目已在 `zz_lg_strings.rpy` 自动生效，无需额外代码|
|2|外层译文加 `[var!t]` 或 `[var!ti]`|`!t`：`6.99 ~ 8.6`；`!ti`：`7.x ~ 8.x`（`6.99` 不支持 `!i`）|变量或对象属性赋值后经 `[var]` 插值进对白、菜单或界面文本（如 `$ custom1 = "…"`、`pagename`、`[Char.full_name]`、短信 `[message!i]`）。直接在**暂存目录**对应 `.rpy` 译文中将 `[var]` 改为 `[var!t]`（若译文内还含嵌套 `[pcname]` 等插值且引擎为 `7.x+`，改为 `[var!ti]`）。不修改 `.lg` 数据库，避免污染文本保护|
|3|`translate <language> python:` 原生钩子|`6.99 ~ 8.6`|全局配置与只读静态数据表（如 `config.window_title`、`config.name`、成就标题表 `cheevo_dict`）。在 `translate <language> python:` 中仅修改显示字段，随语言切换自动执行|
|4|薄函数包装 + `renpy.translate_string()`|`6.99 ~ 8.6`|绕过字符串表的自定义显示函数（如音效字幕 `s_notify`、短信 `receive_text`/`send_text`、敌人/日志构造）、`substitute False` 的 `narrator.add_history`，以及 `%` 提前格式化的 `renpy.notify`。在 `init 999 python:` 中包装原函数，仅在目标语言下对显示参数调用 `renpy.translate_string()`；遇到 `"Journal updated: %s" % name` 这类 `%` 模板，先整串查表，未命中再按源码中的固定前缀/已知变量拆解并查表拼接|
|5|`screen` 覆写、可见 `f-string` 与慎用 `config.replace_text`|视游戏代码而定|处理前 4 招无法覆盖的屏幕拼接或确认面向玩家的 `source_items`（如可见 `tooltip = f"…"`；内部报错与路径类 `f-string` 直接跳过）。**注意**：`config.replace_text` 在 `Text` 执行 `tokenize()` 拆掉 `{i}`、`{color}` 等标签**之后**才按纯文本片段调用，含标签的整句映射永远不命中；仅用于无标签的独立纯文本兜底，且须串联调用游戏原有回调|

# 3. 复核冲突与跳过项

- **`conflicts`**：后端已将 `selected`（最高频候选）写入基线，不会因冲突退回英文。逐项核对 `selected` 是否适合共用；若需换用另一译文，直接在暂存目录对应 `.rpy` 中修改并保证键唯一。
- **`skipped_say`**：
  - `missing_identifier`（单槽旧脚本缺 ID）与 `unrenderable_block`（含无法安全回放的子块语句）**严禁猜测翻译 ID**。
  - 若该对白在运行时确定会走 `translate_string()`（或仅为静态文本），确认其是否已在字符串表生效；否则保留原文并在交付时说明位置。

# 4. 补丁红线与产物核对

1. **统一文件与标记**：所有手工接线代码集中写入 `game/tl/<language>/zz_lg_extra.rpy`。任何新建或修改的 `.rpy` 必须在首行保留 `# LinguaGacha RenPy generated v1`（重导入时宿主凭此识别并排除）。
2. **语言隔离与签名完整**：
   - `init 999 python:` 内的包装函数必须判断 `_preferences.language == "<language>"`，确保切换回原语言时恢复原行为。
   - 保留原函数引用、全部参数签名（`*args, **kwargs`）与返回值；Python 2 游戏（`python_major: 2`）避免使用 f-string 或 Py3 专有语法，非 ASCII 字面量加 `u` 前缀。
   - 严禁修改参与 `==`、`!=`、`in` 或字典键查找的程序值，只翻译显示出口。
3. **脚本自检**：交付前用脚本检查全部修改与新增的 `.rpy`：
   - 首行均含产品标记；
   - 引号、反斜线转义、缩进与 Python 语法无误；
   - `zz_lg_strings.rpy` 中所有 `old` 键全局唯一；
   - `!t` / `!ti` 未误用在 `6.99`（仅允许 `!t`）或非插值字面量上；
   - 交付目录仅含 `<output_dir>/game/`，无 `.reference` 文件或 `renpy_tl_report.json` 混入。

# 5. 字体与交付说明

- **字体部署**：内置字体放在 `game/tl/<language>/fonts/`，由 `game/tl/<language>/zz_lg_font.rpy` 在 `init 999 python hide` 登记 `config.font_replacement_map` 并设置 `translate <language> style default`；`CJK` 同时在 `translate <language> python` 中将 `western` 改为 `unicode` 断行。字体映射在启动时登记，切回原语言后同名字体仍可能保持替换，而断行随语言切换恢复。
- **安装与卸载**：
  - 安装：将 `game/` 复制合并至原版游戏根目录（与可执行文件同级）。
  - 卸载：删除新增的 `game/tl/<language>/`、`game/zz_lg_language.rpy` 及游戏运行生成的对应 `.rpyc`。
  - 说明引导脚本只在首次启动时设置语言偏好；若游戏本身强制指定语言，以游戏内语言设置为准。
- **交付汇报**：除 `SKILL.md` 的通用交付项外，简明列出：
  1. 自动基线统计（对白块、字符串数、字体状态）；
  2. 本次完成的语义接线补全（处理了哪些模块/模式、采用何种方式）；
  3. 仍保留原文的范围与位置（未覆盖的动态源码、跳过对白或刻意保留的程序值）；
  4. 提示用户：接线基于静态代码分析，实机游玩若发现漏翻、误译或异常，直接反馈截图或文本即可快速针对性修补。
