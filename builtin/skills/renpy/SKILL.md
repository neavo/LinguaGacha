---
name: renpy
description: 翻译、审校、分析、修改 RenPy 游戏前必须加载
---

内置解析器识别 Ren’Py 游戏，每个游戏导入为一个工程资产。本技能提供 Ren’Py 在各阶段的方法。

# 来源调查

游戏提交后，按 `game_files.reference.txt` 调查原稿以外的材料（见「原稿与条目」）。可参考范围为 `game/`，排除 `game/cache/` 与 `game/saves/`。

JSON 等数据文件不在原稿中；含待译文本的按 `generic-package` 封装为增补通用包。

# 原稿与条目

每个游戏是一个工程资产，条目的 `file_path` 指向整个游戏。导入时解开 `.rpa` 归档并移出 `.rpy` 源码；导入准备未完成时，游戏目录保持原样，原稿只包含已读取的成员。

在 `sources/<file_path>/` 中，`.rpyc` 和 `.rpymc` 编译脚本使用相同的投影命名：

|文件|内容|
|---|---|
|`game_files.reference.txt`|游戏目录文件清单，每行一个相对路径，包含图片、音频、字体和数据文件；导入时读取失败的文件仍列在其中|
|`__metadata__.json`|`engine_version` 为引擎版本，`python_major` 为 Python 代际；`old_substitutions` 为百分号语义（历史工程中的 `null` 按 `true` 使用）；`common` 为公共界面字符串（`null` 表示收集不完整）；`scripts_incomplete: true` 表示编译脚本有已知遗漏|
|`game/x.rpyc`|编译原件|
|`game/x.rpyc.reference.rpy`|按原始行号还原的近似脚本，不可编译。丢失的注释写作空行，ATL 写作 `# ATL`，6.99 旧式界面写作 `# legacy screen language`，其余无法还原的语句写作 `# <类名>`|
|`game/x.rpyc.reference.json`|`{ internal_file_path, strings }`|

- `source_issues.jsonl` 中 `stage` 为 `reference` 的记录包含投影失败与提取遗漏；提取遗漏也可能出现在已有投影的脚本中，按 `message` 给出的键或 `文件:行号` 定位。
- `strings` 每项为 `{ key, text, usage, write_mode, line, source_line }`，按当前规则从原稿生成，包括因重定向而不产生条目的可写回字符串。旧工程重置前可能缺少其中部分条目，只有实际条目列表中的条目才能提交修改。
- `write_mode`：为 `text` 时表示解码后的文字，导出按字段重新编码；为 `source` 时表示 Python 源码片段（见「源码条目」）。
- `line` 与 `source_line`：
  - `line` 是字符串在 `x.rpyc.reference.rpy` 中的实际行，优先按它读上下文；6.99 旧式界面、ATL 和自定义语句（如 `layeredimage`）内部字符串不在近似脚本中，`line` 为 `null`，改按 `source_line` 定位所属语句。
  - `source_line` 是原始 `.rpy` 行号（未知时为 `null`）；同一原始行拆出多条语句（如三引号对白）时，后续语句的 `line` 顺延增大；菜单选项没有独立行号，`source_line` 取子块首行的上一行，遇空行或注释时会偏前。

# 默认状态

下表说明 `strings[].usage` 与公共界面字符串的默认状态（公共界面字符串不在 `strings` 中，位于 `__metadata__.json` 的 `common`）：

|`usage`|位置|默认状态|
|---|---|---|
|`say`|对白，以及 `renpy.say` 的第 2 个参数|`NONE`|
|`menu`|菜单标题与选项|`NONE`|
|`display`|代码和界面中的显示参数（见下表）|`NONE`|
|`paragraph`|`_p()` 段落文本|`NONE`|
|`string`|`translate None strings` 的 `new`（基础语言字符串表）|`NONE`|
|`common`|引擎公共界面字符串中尚未出现在基础语言字符串表的部分|`NONE`|
|`code`|其余代码与界面字面量、动态片段和源码条目|`RULE_SKIPPED`|

`RULE_SKIPPED` 只由导入写入。放行待翻译时提交 `NONE`，提交译文时使用 `PROCESSED`。

字面量必须是参数的完整值，或 `%` 运算的左操作数，才按位置判为 `display`；位于列表、字典或其他调用中的字面量判为 `code`。参数外层的运算不影响判定（例如 `_("Hello") + name` 中的 `Hello` 为 `display`），但字面量与参数之间有 `+` 等运算时判为 `code`（例如 `Text("Hello " + name)` 中的 `Hello ` 为运行时拼接片段，译文须保证拼接通顺）。

|位置|判定|
|---|---|
|`_`、`__`、`___` 的第 1 个参数|`display`|
|`Character`、`Text`、`Notify`、`Confirm`、`renpy.notify`、`renpy.input` 的第 1 个参数，或对应的 `name=`、`text=`、`message=`、`prompt=`|`display`|
|任意调用的 `what=`、`tooltip=`、`alt=`、`prompt=`（如 `narrator.add_history(what="…")`）|`display`|
|`define config.name`、`config.window_title`、`gui.about` 的整个值|`display`|
|界面 `text`、`textbutton`、`label` 的第 1 个位置参数，以及任意控件的 `text`、`tooltip`、`alt` 属性|`display`|
|6.99 旧式界面中 `text`、`textbutton`、`label`、`Character`、`Text`、`_`、`__`、`___`、`_p` 的第 1 个参数|`display`|
|其他调用的参数（如 `who=`、`font=`、`kind=`）以及赋值、列表、字典中的字面量|`code`|

以下字符串不产生条目：

- 非基础语言的 `translate` 块与 `translate <语言> strings`。
- f-string 插值内部的字符串（归属所在源码条目）。
- 空字符串，以及 `source_issues.jsonl` 标记为写回组不完整或无法解析的位置。
- 重定向位置：对白、菜单、显示或段落文本已作为 `old` 出现在 `translate None strings` 中时，引擎显示该表的 `new`，应翻译对应 `string` 条目。

# 源码条目

f-string 产生 `write_mode` 为 `source` 的 `code` 条目（如 `f"Hello {name}"`、`f"Hello"`）；隐式拼接中只要含一段 f-string，整段拼接即为一个源码条目（如 `"Hello " f"{name}"`）。

- `src` 与 `dst` 均为完整 Python 源码片段，覆盖导出时按原样写回原位置。
- 只翻译字面文字，前缀、引号、转义、插值表达式、`!r` 等转换与 `:>10` 等格式说明保持原样，不得改变插值的求值结果和次数。
- 导出不校验源码语法；引号未闭合或表达式损坏会导致游戏加载报错。这类条目不属于纯显示文本，按「当前对话翻译」处理。

# 控制符与占位符

翻译时须保留以下结构（文本保护默认保护插值、文本标签与 `%` 格式记号）：

- 插值整体保留，例如 `[name]`、`[a[0]]`、`[x!t]`、`[n:.2f]`；`[[`、`{{` 表示字面的 `[`、`{`。
- 文本标签整体保留并配对，例如 `{b}…{/b}`、`{color=#fff}…{/color}`、`{a=[url]}…{/a}`。
- `{#…}` 查表上下文原样保留。
- `%` 运算的左操作数须保持记号序列与原文一致（含字面 `%%`）：`%s`、`%d` 按位置代入不可换序，`%(name)s` 按名称代入可换序，单独的 `%` 写作 `%%`。
- 调用 `.format()` 的字符串保留 `{0}`、`{name}` 等格式字段，字面 `{`、`}` 写作 `{{`、`}}`。

导出对 `%` 与 NUL 的处理：

- `old_substitutions` 为 `true` 或 `null` 时，导出自动转义对白和菜单中的单独 `%`，`%%` 与 `%(name)s` 原样写回；为 `false` 时 `%` 原样写回。
- NUL 按字段编码写回，源码条目原样替换；发现 NUL 时核对原文，避免源码原始 NUL 导致加载失败。
- 导出不校验插值、文本标签、`{#…}` 与 `%` 记号，相关问题须由文本保护警告和「翻译后检查」拦截。

# 显示与程序值

按读取代码判断字符串用途，以下程序值保持原文：

- 比较值（`==`、`!=`、`in` 两侧）、字典键与下标 `x["…"]`。
- `persistent.*` 的值、`config.save_directory`、`config.version`、`build.*`（改动 `config.save_directory` 会导致找不到旧存档）。
- `Jump`、`Call`、`Show`、`Play`、`SetVariable` 等动作的程序参数，以及 `Preference("music volume")` 等设置名。
- 图像标签（如 `ShowingSwitch("callum sidenormal", …)`、`Live2D(tag=…)`）、条件表达式字符串（如 `ConditionClass("AlisonBlaire in Partners")`）、资源路径、label 名和 screen 名。
- 仅拼接路径、键或数值的 f-string（如 `f"images/{name}.png"`、`f"{count}"`）。

插值变量 `[var]` 的源值只有在全部读取位置均为显示用途时才修改。原文相同只是搜索线索，不能单独证明依赖关系或共用译文。

# 可见文本补漏

候选为含源语言文字的 `RULE_SKIPPED` 条目，逐条处理：

1. 用原文在 `strings[].text` 中定位 `usage` 为 `code` 的位置，按 `line` 读取 `x.rpyc.reference.rpy` 上下文（多处出现时逐处判断）。
2. 在全部 `*.rpyc.reference.rpy` 中追踪读取该值的函数、`screen`、`def`、类或插值与比较位置。
3. 按读取结果判定：
   - 显示到界面、对话、提示或历史记录：`显示`，按「当前对话翻译」处理。
   - 用作程序值：`保留`。
   - 找不到读取代码或用途无法确认：`未决`。

常见显示线索：自定义提示（`tt.Action("…")`）、字幕或旁白参数（`s_play(desc="…")`）、短信函数参数（`send_text` / `receive_text`）、存档说明（`renpy.save(extra_info="…")`）、经 `[var]` 显示的赋值、`define` 中经下标或循环显示的容器、以及 `show screen x("…")` 的参数。

# 翻译后检查

译文写入后，用脚本对最新快照批量检查本次写入的条目及依赖位置：

|检查|方法|处理|
|---|---|---|
|控制符与占位符|读取 `warnings` 中本次条目的 `TEXT_PRESERVE`，再核对插值与文本标签一致、`[`/`{` 闭合、`{#…}` 一致、`%` 左操作数记号序列及 `.format()` 格式字段|按「控制符与占位符」恢复|
|源码条目|逐条比对 f-string 原文与译文的前缀、引号、转义、插值表达式与格式说明|按原文恢复源码结构|
|本次放行的条目|逐条复核读取位置|确认为程序值的恢复原文：`dst: ""`，`status: "EXCLUDED"`|

# 写回与验证

Ren’Py 支持两种离线导出方式，均只交付单语成果：

|导出方式|调用参数|安装前提|覆盖范围与限制|
|---|---|---|---|
|覆盖游戏文件（默认）|`generateFiles()`|已准备的游戏目录（归档已解开、源码已移出）|覆盖全部已提交译文（含 `code` 与 `source`）。仅当改动影响其他语言查询键时依赖完整字符串表；`scripts_incomplete: true` 或字符串表读取失败会阻止此类修改导出，而 `code`、字符串表 `new` 与未改动条目不依赖全表|
|独立 `tl` 语言包|`generateFiles({ renpy: { mode: "tl" } })`|原版游戏根目录（免解包，合并进 `game/`，即装即卸）|覆盖标准对白块与字符串表（`menu`、`display`、`paragraph`、`string`、`common`）。Python 动态显示文本与源码条目无法自动进入标准 `tl`；原稿文件清单占用同名语言目录或已分析脚本定义同名语言时，后端拒绝生成|

## 1. 确定导出参数

1. **选择导出方式**：优先采用用户本轮明确要求或 `project-knowledge.md` 已记录的长期决定。均未明确时，先在正文简述两种方式的安装前提与 Python 显示文本的覆盖差异（若工程含大量已译 `code`/`source` 或无标准对白，特别说明独立 `tl` 包的覆盖限制），再调用 `ask_user`：
   - 第 1 项：`覆盖游戏文件（默认）`
   - 第 2 项：`独立 tl 语言包`
2. **确定字体选项**：目标语言为 `ZH`、`ZH-HANT`、`JA`、`KO`、`RU` 时，两种方式默认附带应用内置字体（`CJK` 同时启用 `unicode` 断行）。仅当用户明确要求保留游戏原字体时传入 `font: "none"`。

## 2. 覆盖游戏文件

1. 调用 `generateFiles()`（保留原字体时传 `{ renpy: { font: "none" } }`）。
2. 后端按固化原稿核对身份后改写受影响的编译脚本（同一节点被多条语句共享时同步改写，代码字面量按区间改写），并生成 `game/zz_lg_language.rpy`（首次启动重置语言偏好）与 `game/zz_lg_strings.rpy`（公共界面字符串及改键后的多语言映射）。
3. 核对暂存产物目录完整后进入交付。

## 3. 独立 `tl` 语言包

1. 调用 `generateFiles({ renpy: { mode: "tl" } })`（保留原字体时加 `font: "none"`），取得返回的 `renpy_tl_reports`。
2. 逐资产读取 `report_path` 指向的工作区缺口清单（不进入交付目录）：
   - `output_dir` 相对于 `output_path`，对应暂存目录中的资产目录。
   - 缺口项的 `file` 为编译脚本路径，`line` 为原始脚本行号；在对应 `*.rpyc.reference.json` 中用 `source_line` 对齐后，按其 `line` 读取 `*.rpyc.reference.rpy` 上下文。
3. 按三类缺口核对并按需补充：

|缺口字段|含义|处理方式|
|---|---|---|
|`conflicts`|同 `key` 存在多译文（`kind` 为 `string` 或 `say_id`），后端未写入基线|结合原稿选定可共用译文：`string` 冲突补入 `game/tl/<language>/zz_lg_strings.rpy` 且保证 `old` 唯一；`say_id` 冲突保留引擎 ID 补入对应对白文件|
|`unmapped`|已翻译但无法自动进入标准 `tl` 的 `code` 条目（`write_mode` 为 `text` 或 `source`）|`source` 动态源码片段保留原文，不写正则反推。剧情主要由 `code` 生成时，向用户说明缺口并建议改用覆盖导出；仅对少量经原稿确认未命中字符串表的静态显示文本，可在 `game/tl/<language>/zz_lg_extra.rpy` 中编写精确字典 `config.replace_text`（见下文约束），严禁全局子串或 Trie 替换|
|`skipped_say`|单槽旧脚本缺 ID（`missing_identifier`）或翻译块含复杂语句无法安全还原（`unrenderable_block`）|不猜测 ID，保留原文并在交付时说明位置|

4. **补充脚本与产物核对**：
   - 任何手工新增或修改的 `.rpy` 必须在首行保留产品标记 `# LinguaGacha RenPy generated v1`（重导入时宿主凭此识别并排除）。
   - `config.replace_text` 仅在目标语言激活时生效，先应用精确映射，再串联调用游戏原有 `config.replace_text` 回调；只放已确认缺口的条目，不重复塞入字符串表已有内容。
   - 核对补充脚本的语法、引号转义与 `old` 键唯一性，确认交付目录仅含 `<output_dir>/game/`，缺口清单等工作材料留在工作区。

# 交付说明

按本次导出方式说明安装与卸载：

- **覆盖游戏文件**：将产物覆盖至已准备的游戏目录（归档已解开、源码已移出）。
- **独立 `tl` 语言包**：将 `game/` 复制合并至原版游戏根目录（与可执行文件同级）；卸载时删除本次新增的 `game/tl/<language>/`、`game/zz_lg_language.rpy` 及游戏运行编译生成的对应 `.rpyc`。引导脚本只在首次启动时设置语言偏好，若游戏强制指定语言则以游戏设置为准。

交付时按下表检查，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|`source_issues.jsonl` 有本游戏记录|涉及的成员和位置，其中的文字可能仍显示原文|
|`__metadata__.json` 的 `common` 为 `null` 或 `scripts_incomplete` 为 `true`|设置、存读档等引擎界面的文字仍显示原文|
|近似脚本中含源语言文字的自定义语句在 `strings` 中无对应项|这些自定义语句的文字仍显示原文|
|「来源调查」发现的数据文件未封装为通用包|其中的文字仍显示原文|
|自动附带了应用内置字体|已附带正体与粗体字体（`CJK` 已启用 `unicode` 断行）；独立 `tl` 包的字体映射在脚本加载时登记，切换语言后同名原游戏字体仍可能保持替换，而中日韩断行随语言切换恢复|
|目标语言为 `AR`、`TH` 等内置字体未覆盖的文字|本次未自动替换字体，建议通过字体工具或手动替换为支持该文字的字体|
|独立 `tl` 语言包存在未覆盖的 `unmapped`、`skipped_say` 或未裁决 `conflicts`|说明对应数量、主要位置及原因，并提示如需完整覆盖可改用覆盖游戏文件导出|

每次交付都说明：

- 读档后，存档和历史记录中已保存的文本仍显示原文。
- 可见文本补漏和「显示与程序值」判断依据静态代码调查，无法证明没有遗漏，建议用户在游戏中抽查并用截图定位遗漏。

# 字体

- **自动应用范围**：目标语言为 `ZH`、`ZH-HANT`、`JA`、`KO`、`RU` 且未设置 `font: "none"` 时，两种导出默认随产物附带应用内置正体（`LGBaseFont-Regular.ttf`）与粗体（`LGBaseFont-Bold.ttf`）；其中 `CJK` 同步调整 `western` 样式为 `unicode` 断行，`RU` 保持 `western`。其余语言（拉丁艺术字与内置字体未覆盖的 `AR`、`TH`）不自动替换。
- **覆盖导出与独立字体工具**：在 `game/` 下放置 `DejaVuSans.ttf` 和 `DejaVuSans-Bold.ttf` 遮蔽引擎默认正粗体，按原路径覆盖游戏自带 `.ttf`/`.otf`（按文件名区分粗体，不改样式引用）；`CJK` 生成 `game/zz_lg_font.rpy`，在 `init 1999 python` 中将 `western` 样式改为 `unicode`。覆盖导出与字体工具共用目标路径，最后写入者生效。
- **独立 `tl` 语言包**：字体放在 `game/tl/<language>/fonts/`，通过 `game/tl/<language>/zz_lg_font.rpy` 在 `init 999 python hide` 登记 `config.font_replacement_map` 并设置 `translate <language> style default`；`CJK` 在 `translate <language> python` 中将 `western` 改为 `unicode`。字体映射在加载时登记，切换回原语言后同名字体仍可能替换；中日韩断行随语言切换恢复。
