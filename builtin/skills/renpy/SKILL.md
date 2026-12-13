---
name: renpy
description: 翻译、审校、分析、修改 RenPy 游戏或 .rpy 文件前必须加载
---

内置解析器识别完整 Ren’Py 游戏目录，每个游戏导入为一个工程资产。独立 `.rpy` 翻译脚本及旧版 `.rpy` 迁移包由 `generic-package` 封装为 `.generic` 资产处理；遇到此类材料时同时加载 `generic-package` 并按 `references/rpy.md` 执行各阶段（沿用本技能的「控制符与占位符」）。原生游戏采用独立 `tl` 语言包导出时，按需读取 `references/tl.md`。

# 来源调查

## 导入前分流

- **独立 `.rpy` 文件、`tl` 目录或 `.rpy` 通用包（`.generic` 资产）**：加载 `generic-package`，按 `references/rpy.md` 处理。
- **完整 Ren’Py 游戏目录**（`inspectSources` 识别为 `RENPY`）：用户未明确指定导入哪份数据时，提交前先检查 `game/tl/` 是否存在未翻译的空 `tl` 骨架（排除 `None` 语言及首行含 `# LinguaGacha RenPy generated v1` 的生成物，抽样确认目标对白仍与模板一致或为空、`strings` 块以 `new ""` 为主）。
  - 检测到此类空 `tl` 文件时**先不提交导入**。在正文列出发现的 `game/tl/<lang>/` 目录与文件概况，简述两种方式差异后请用户决定：

|导入方式|特点|
|---|---|
|导入原生 Ren’Py 游戏（推荐）|内置解析完整编译脚本，支持覆盖式与独立 `tl` 导出（若后续导出同名独立 `tl` 语言包，需先移除原目录中占用的同名 `game/tl/<lang>/`）|
|导入现有 `game/tl/<lang>/` 翻译文件|按 `references/rpy.md` 封装为 `.generic` 资产，译完直接写回该 `tl` 目录，不改动原游戏其余文件|

  - 仅 1 个候选空 `tl` 目录时调用 `ask_user`（第 1 项「导入原生 Ren’Py 游戏（推荐）」，第 2 项「导入现有 `tl/<lang>` 翻译文件」）；多候选目录导致超过 3 项时，按系统指令在普通对话中请用户选择。

## 游戏提交后

按 `game_files.reference.txt` 调查原稿以外的材料（见「原稿与条目」）。可参考范围为 `game/`，排除 `game/cache/` 与 `game/saves/`。

JSON 等外部数据文件不在原稿中；含待译文本的按 `generic-package` 封装为增补通用包。

# 原稿与条目

每个游戏是一个工程资产，条目的 `file_path` 指向整个游戏。导入时解开 `.rpa` 归档并移出与编译脚本一致的活动 `.rpy` 源码；导入准备未完成时，游戏目录保持原样，原稿只包含已读取的成员。

`sources/<file_path>/` 中，`.rpyc` 与 `.rpymc` 编译脚本使用相同的投影命名：

|文件|内容|
|---|---|
|`game_files.reference.txt`|游戏目录文件清单，每行一个相对路径，包含图片、音频、字体与数据文件；导入时读取失败的文件仍列在其中|
|`__metadata__.json`|`engine_version` 为引擎版本，`python_major` 为 Python 代际；`old_substitutions` 为百分号语义（历史工程的 `null` 按 `true` 使用）；`common` 为公共界面字符串（`null` 表示收集不完整）；`scripts_incomplete: true` 表示编译脚本有已知遗漏|
|`game/x.rpyc`|编译原件|
|`game/x.rpyc.reference.rpy`|按原始行号还原的近似脚本，不可编译。丢失注释写作空行，ATL 写作 `# ATL`，6.99 旧式界面写作 `# legacy screen language`，其余无法还原语句写作 `# <类名>`|
|`game/x.rpyc.reference.json`|`{ internal_file_path, strings }`，每项为 `{ key, text, usage, write_mode, line, source_line }`|

- `source_issues.jsonl` 中 `stage` 为 `reference` 的记录包含投影失败与提取遗漏；提取遗漏也可能出现在已有投影的脚本中，按 `message` 给出的键或 `文件:行号` 定位。
- `strings` 按当前规则从原稿生成，包含被重定向而不产生条目的可写回位置；只有实际条目列表中的条目才能提交修改。
- `write_mode`：`text` 表示解码后的纯文字，导出按字段重新编码；`source` 表示 Python 源码片段（见「源码条目」）。
- `line` 与 `source_line`：
  - `line` 是字符串在 `x.rpyc.reference.rpy` 中的实际行，优先用于读上下文；6.99 旧式界面、ATL 与自定义语句内部字符串不在近似脚本中，`line` 为 `null`，改按 `source_line` 定位所属语句。
  - `source_line` 是原始 `.rpy` 行号（未知时为 `null`）；多行语句拆分时后续语句的 `line` 顺延增大；菜单选项取子块首行的上一行，遇空行或注释时会偏前。

# 默认状态

下表说明 `strings[].usage` 与公共界面字符串的默认状态（公共界面字符串位于 `__metadata__.json` 的 `common`）：

|`usage`|位置|默认状态|
|---|---|---|
|`say`|对白语句，以及 `renpy.say` 的第 2 个参数|`NONE`|
|`menu`|菜单标题与选项|`NONE`|
|`display`|代码与界面中的明确显示参数（见下表）|`NONE`|
|`paragraph`|`_p()` 段落文本|`NONE`|
|`string`|`translate None strings` 的 `new`（基础语言字符串表）|`NONE`|
|`common`|引擎公共界面字符串中尚未出现在基础语言字符串表的部分|`NONE`|
|`code`|其余代码与界面字面量、动态拼接片段与源码条目|`RULE_SKIPPED`|

`RULE_SKIPPED` 只由导入写入。放行待翻译时提交 `NONE`，提交译文时提交 `PROCESSED`。

字面量须是参数的完整值或 `%` 运算的左操作数才按位置判为 `display`；位于列表、字典或其他调用中，或与参数之间隔着 `+` 等运算时判为 `code`（例如 `_("Hello") + name` 中 `Hello` 为 `display`，`Text("Hello " + name)` 中 `Hello ` 为 `code`）：

|位置|判定|
|---|---|
|`_`、`__`、`___` 的第 1 个参数|`display`|
|`Character`、`Text`、`Notify`、`Confirm`、`renpy.notify`、`renpy.input`、`ui.text`、`ui.textbutton`、`ui.label` 的第 1 个参数，或对应的 `name=`、`text=`、`message=`、`prompt=`、`label=`|`display`|
|任意调用的 `what=`、`tooltip=`、`alt=`、`prompt=`（如 `narrator.add_history(what="…")`）|`display`|
|`define config.name`、`config.window_title`、`gui.about` 的整个值|`display`|
|界面 `text`、`textbutton`、`label` 的第 1 个位置参数，以及任意控件的 `text`、`tooltip`、`alt` 属性|`display`|
|6.99 旧式界面中 `text`、`textbutton`、`label`、`Character`、`Text`、`_`、`__`、`___`、`_p` 的第 1 个参数|`display`|
|其他调用参数（如 `who=`、`font=`、`kind=`）以及赋值、列表、字典中的字面量|`code`|

以下字符串不产生条目：

- 非基础语言的 `translate` 块与 `translate <语言> strings`。
- f-string 插值内部的字符串（归属所在源码条目）。
- 空字符串，以及 `source_issues.jsonl` 标记为写回组不完整或无法解析的位置。
- 重定向位置：对白、菜单、显示或段落文本已作为 `old` 出现在 `translate None strings` 中时，引擎显示该表的 `new`，应翻译对应 `string` 条目。

# 源码条目

f-string 及含 f-string 的隐式拼接产生 `write_mode` 为 `source` 的 `code` 条目（如 `f"Hello {name}"`、`"Hello " f"{name}"`）：

- `src` 与 `dst` 均为完整 Python 源码片段，导出覆盖式翻译包时按原样写回原位置。
- 只翻译字面文字，前缀、引号、转义、插值表达式、`!r` 等转换与 `:>10` 等格式说明保持原样，不得改变插值的求值结果与次数。
- 导出不校验源码语法，引号未闭合或表达式损坏会导致加载报错。这类条目按「当前对话翻译」处理。

# 控制符与占位符

翻译时须保留以下结构（文本保护默认覆盖插值、文本标签与 `%` 格式记号）：

- 插值整体保留，例如 `[name]`、`[a[0]]`、`[x!t]`、`[n:.2f]`；`[[`、`{{` 表示字面 `[`、`{`。
- 文本标签整体保留并配对，例如 `{b}…{/b}`、`{color=#fff}…{/color}`、`{a=[url]}…{/a}`。
- `{#…}` 查表上下文原样保留。
- `%` 运算的左操作数保持记号序列与原文一致（含字面 `%%`）：`%s`、`%d` 按位置代入不可换序，`%(name)s` 按名称代入可换序，字面 `%` 写作 `%%`。
- 调用 `.format()` 的字符串保留 `{0}`、`{name}` 等格式字段，字面 `{`、`}` 写作 `{{`、`}}`。

导出对 `%` 与 NUL 的处理：

- `old_substitutions` 为 `true` 或 `null` 时，导出自动转义对白与菜单中的单独 `%`，`%%` 与 `%(name)s` 原样写回；为 `false` 时 `%` 原样写回。
- 发现 NUL 时核对原文，避免源码原始 NUL 导致加载失败。
- 导出不校验插值、标签、`{#…}` 与 `%` 记号，相关问题由文本保护警告与「翻译后检查」拦截。

# 显示与程序值

按读取代码判断字符串用途，以下程序值保持原文：

- 比较值（`==`、`!=`、`in` 两侧）、字典键与下标 `x["…"]`。
- `persistent.*` 的值、`config.save_directory`、`config.version`、`build.*`（改动 `config.save_directory` 会导致找不到旧存档）。
- `Jump`、`Call`、`Show`、`Play`、`SetVariable` 等动作的程序参数，以及 `Preference("music volume")` 等设置名。
- 图像标签（如 `ShowingSwitch("callum sidenormal", …)`、`Live2D(tag=…)`）、条件表达式字符串、资源路径、label 名与 screen 名。
- 仅拼接路径、键或数值的 f-string（如 `f"images/{name}.png"`、`f"{count}"`）。

插值变量 `[var]` 的源值只有在全部读取位置均为显示用途时才修改。原文相同只是搜索线索，不能单独证明依赖关系或共用译文。

# 可见文本补漏

候选为含源语言文字的 `RULE_SKIPPED` 条目，逐条按读取代码裁定：

1. 用原文在 `strings[].text` 中定位 `usage` 为 `code` 的位置，按 `line` 读取 `x.rpyc.reference.rpy` 上下文（多处出现时逐处判断）。
2. 在全部 `*.rpyc.reference.rpy` 中追踪读取该值的函数、`screen`、`def`、类、插值与比较位置。
3. 按读取结果判定：
   - 显示到界面、对话、提示或历史记录：`显示`，按「当前对话翻译」处理。
   - 用作程序值：`保留`。
   - 找不到读取代码或用途无法确认：`未决`。

常见显示线索：自定义提示（`tt.Action("…")`）、字幕或旁白参数（`s_play(desc="…")`）、短信函数参数（`send_text` / `receive_text`）、存档说明（`renpy.save(extra_info="…")`）、经 `[var]` 显示的变量赋值、`define` 中经下标或循环显示的容器、以及 `show screen x("…")` 的参数。

# 翻译后检查

译文写入后，用脚本对最新快照批量检查本次写入的条目及依赖位置：

|检查|方法|处理|
|---|---|---|
|控制符与占位符|读取 `warnings` 中本次条目的 `TEXT_PRESERVE`，复核插值、文本标签配对、`[`/`{` 闭合、`{#…}`、`%` 左操作数与 `.format()` 字段|按「控制符与占位符」恢复|
|源码条目|逐条比对 f-string 原文与译文的前缀、引号、转义、插值表达式与格式说明|按原文恢复源码结构|
|本次放行条目|逐条复核读取位置|确认为程序值的恢复原文：`dst: ""`，`status: "EXCLUDED"`|

# 写回与验证

Ren’Py 支持两种离线单语导出方式：

|导出方式|调用参数|安装前提|特点|
|---|---|---|---|
|覆盖式翻译包（默认）|`generateFiles()`|已准备的游戏目录（归档已解开、源码已移出）|直接改写编译脚本，完整覆盖全部已提交译文（含 `code` 与 `source`）|
|独立 `tl` 语言包|`generateFiles({ renpy: { mode: "tl" } })`|原版游戏根目录（免解包，合并进 `game/`，即装即卸）|生成明文 UTF-8 标准 `tl` 基线；绕过标准字符串表的动态文本由 Agent 结合原稿定点接线，无法低成本可靠接通的长尾动态源码保留原文并如实披露|

## 1. 确定导出参数

1. **选择导出方式**：优先沿用用户本轮明确要求或 `project-knowledge.md` 的长期决定。均未明确时，在正文简述两种方式的安装前提与特点，再调用 `ask_user`：
   - 第 1 项：`覆盖式翻译包（默认）`
   - 第 2 项：`独立 tl 语言包`
2. **确定字体选项**：默认按「字体」中的语言策略附带应用内置正体与粗体字体；仅当用户明确要求保留游戏原字体时传入 `font: "none"`。

## 2. 执行写回

- **覆盖式翻译包（默认）**：
  1. 调用 `generateFiles()`（保留原字体时传 `{ renpy: { font: "none" } }`）。
  2. 仅当改动影响其他语言查询键时依赖完整字符串表；`scripts_incomplete: true` 或字符串表读取失败会阻止此类修改导出。
  3. 后端改写受影响的 `.rpyc`/`.rpymc`，并生成 `game/zz_lg_language.rpy` 与 `game/zz_lg_strings.rpy`。核对暂存产物完整后进入交付。
- **独立 `tl` 语言包**：读取 `references/tl.md`，执行其中的「写回与验证」。

# 交付说明

覆盖式翻译包交付时，说明将产物覆盖至已准备的游戏目录（归档已解开、源码已移出）；独立 `tl` 语言包补充执行 `references/tl.md` 的「交付说明」。

按下表检查，只说明本游戏满足的项：

|条件|向用户说明|
|---|---|
|`source_issues.jsonl` 有本游戏记录|涉及的成员和位置，其中的文字可能仍显示原文|
|`__metadata__.json` 的 `common` 为 `null` 或 `scripts_incomplete` 为 `true`|设置、存读档等引擎界面文字仍显示原文|
|近似脚本中含源语言文字的自定义语句在 `strings` 中无对应项|这些自定义语句的文字仍显示原文|
|「来源调查」发现的数据文件未封装为通用包|其中的文字仍显示原文|
|自动附带了应用内置字体|已附带应用内置正体与粗体字体（`CJK` 已同步启用 `unicode` 断行）|
|目标语言未触发自动附带字体（或用户传入 `font: "none"`）|本次沿用游戏原字体；如出现方框或缺字，可通过字体工具替换为应用内置字体或自备 `.ttf`|

每次交付都说明：

- 读档后，存档与历史记录中已保存的文本仍显示原文。
- 可见文本补漏与「显示与程序值」判断依据静态代码调查，无法证明没有遗漏，建议在游戏中抽查并用截图定位问题以便继续修补。

# 字体

未传入 `font: "none"` 时，按目标语言自动附带应用内置正体（`LGBaseFont-Regular.ttf`）与粗体（`LGBaseFont-Bold.ttf`）：

|目标语言|自动附带内置字体|断行调整|
|---|---|---|
|`ZH`、`ZH-HANT`、`JA`、`KO`|是|将 `western` 样式改为 `unicode`|
|`RU`、`AR`、`TH`、`VI`|是|保持 `western`|
|其他语言|否（沿用游戏原字体）|保持原样式|

不同交付方式的字体落盘机制：

- **覆盖式翻译包与独立字体工具**：在 `game/` 下放置 `DejaVuSans.ttf` 与 `DejaVuSans-Bold.ttf` 遮蔽引擎默认正粗体，并按原路径覆盖游戏自带 `.ttf`/`.otf`（按文件名区分粗体，不改样式引用）；`CJK` 生成 `game/zz_lg_font.rpy`，在 `init 1999 python` 中将 `western` 改为 `unicode`。两者共用目标路径，最后写入者生效。
- **独立 `tl` 语言包**：内置字体放在 `game/tl/<language>/fonts/`，由 `game/tl/<language>/zz_lg_font.rpy` 在 `init 999 python hide` 登记 `config.font_replacement_map` 并设置 `translate <language> style default`；`CJK` 同时在 `translate <language> python` 中将 `western` 改为 `unicode` 断行。字体映射在启动时登记，切回原语言后同名字体可能保持替换，断行随语言切换恢复。
