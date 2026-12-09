本文提供独立 Ren’Py `.rpy` 翻译脚本与旧版 `.rpy` 迁移包在各阶段的方法，配合主技能 `SKILL.md`（沿用其「控制符与占位符」）及 `generic-package` 使用。

# 来源调查

按材料形态确定处理入口：

|材料形态|识别特征|处理入口|
|---|---|---|
|原始 `.rpy` 脚本|独立 `.rpy` 文件或 `game/tl/<lang>/` 目录|调查块结构后按「导入准备」封装为单个 `.generic`|
|正式 `.rpy` 通用包|展开含 `files/` 底稿目录、写回脚本、`README.md` 与带 `file` 字段的 `items.json`|按包内定位说明处理或写回|
|旧版迁移包|展开含 `files/`（或早期单文件 `source.rpy`），且 `items.json` 含 `renpy_rpy_ref`、`legacy_template` 或 `legacy_file_type`|沿用已有条目，写回按「写回与验证」处理|

## 块边界与配对

- **块划分**：仅 `translate <lang> <label>:` 界定块边界，**跨块不配对**；`strings` 为字符串表块，`python` 为脚本块（跳过），其余 `<label>` 为对白块。
- **注释区分**：`# game/...:行号` 与 `# TODO:` 仅提供上下文，不是模板行；对白模板注释行只剥去行首一层 `#` 及一个可选空格。
- **配对规则**：
  - `strings` 块只将 `old "..."` 与紧随其后的 `new "..."` 配对；连续多个 `old` 时跳过未配对前项，仅配对最后一个待定 `old`。
  - 对白块夹杂无关语句时，按顺序以骨架和正文前字符串数量对齐；不同说话人变量禁止错配。

## 说话人、属性与尾随参数

**顶层字符串才是正文**，括号或下标内的字符串属于 `who` 表达式或尾随参数：

|语句形态|示例|姓名槽位与处理|
|---|---|---|
|裸字面量姓名|`"Alice" "Hello"`、`'Alice' "Hello"`、`u'艾丽丝' "Hello"`、`r'A\B' "Hello"`|提取为 `name`，保留原引号与前缀槽位|
|括号相邻拼接|`("Al" "ice") "Hello"`|拼接后提取为 `name`|
|静态包装或 `Character`|`_("Alice") "Hello"`、`Character("Alice", color="#fff", callback=fn) "Hello"`|仅提取第 1 个静态字符串参数，不动其余参数|
|变量、动态或旁白|`e "Hello"`、`Character(None, ...)`、`Character("expr", dynamic=True)`、`people["Alice"] "Hello"`、`"Hello"`|无姓名槽位（省略 `name`），仅译正文|
|角色立绘属性|`"Alice" happy -sad "Hello"`、`Character("Alice", image="alice") happy "Hello"`、`_("Alice") @ happy "Hello"`|原样保留，不入姓名或正文|
|旁白尾随关键字|`"Narration" with "transition"`|`with`、`nointeract`、`id` 为对白后缀，首串是旁白正文|
|尾随函数或回调参数|`with PushMove("x")`、`(cb_name="mr")`、`(multiple=2)`|属程序参数，严禁修改且不参与配对计数|

## 过滤与已有译文

- **跳过范围**：空原文、完整资源引用（纯 URL、Base64 data URI 或纯资源路径；含正文混合句保留）、纯插值 `[var]` 或去除 `{...}` / `[...]` 后无可见文字的纯控制串；**例外**：以 `{#...}` 或 `{image=...}` 开头保留待译资格。
- **已有译文**：目标行正文非空且与原文不同，或姓名槽位已修改（即使正文与原文相同）均视为已翻译；按用户目标跳过已完成行，或全量提取并在提交资产后回填 `dst`、`name_dst` 与 `PROCESSED`。

# 导入准备

无论单个 `.rpy` 还是整套 `game/tl/<lang>/` 目录，均按 `generic-package` 封装为单个多文件 `.generic` 资产：

- **底稿**：原样保存至 `files/<相对路径>`，保留目录层级与无待译条目的 `.rpy`。
- **`items.json`**：每条记录写 `message`、可选字符串 `name`（无姓名时省略）、`file`（对应 `files/<file>`），以及所属块（`lang`、`label`、`kind`）、模板/目标行号和字面量槽位等私有定位。
- **恢复材料**：全包保存 1 份写回脚本（按 `file` 分组写回 `files/` 目录树）与 1 份 `README.md`（标明适用技能 `renpy` 含 `references/rpy.md` 与 `generic-package`、编码与槽位约定）；代表样本覆盖转义引号、连续空格、换行、角色属性与尾随参数。

# 原稿与条目

通用包展开在 `sources/<file_path>/`，底稿位于 `files/` 目录，条目 `row_number` 与 `items.json` 数组下标一一对应。旧版迁移包的私有定位字段如下：

|字段|定位方式|
|---|---|
|`file`|底稿相对路径，对应 `files/<file>`；早期单文件迁移包无此字段，直接读根目录 `source.rpy`|
|`legacy_file_path`|可选，旧档路径因冲突或不可移植字符避让时记录原始资产路径|
|`renpy_rpy_ref`|原 `block`（`lang`、`label`、`kind`）、`pair`（1-based `template_line` / `target_line`）与 `slots`（`NAME`、`DIALOGUE`、`STRING` 对应字面量序号）|
|`legacy_template`|远古字符串定位，保存原注释模板行文本；`renpy_rpy_ref` 为 `null` 时结合所属块与底稿匹配|
|`legacy_row`|原条目行号；定位缺失时结合原文与对应底稿复核|
|`legacy_file_type`|原资产类型（`RENPY_RPY` 或 `NONE`）|

- **旧版槽位核对**：历史 v1 `renpy_rpy_ref.slots` 不识别单引号姓名（如 `'Alice' "Hello"`），`DIALOGUE` 的 `lit_index` 可能少算 `1`；写回旧迁移包时以对应底稿实查槽位为准，不盲信旧下标。

# 翻译后检查

执行 `SKILL.md`「控制符与占位符」检查，并额外核对：

- 正文中的引号、反斜杠、换行与连续空格在 Ren’Py 字面量中转义正确且引号闭合。
- 带 `name_dst` 的条目不含破坏说话人语法的字符或非预期换行。

# 写回与验证

## 状态与目标值对齐

消费同一工程版本的 `items/entries.jsonl` 与 `generateFiles()` 返回的写回输入（`<writeback.input_path>/<file_path>/items.json`），按 `file_path` 和 `row_number` 对齐：

|条目状态|写回行为|
|---|---|
|`PROCESSED`|按槽位写入最终正文与译名；已完成空译文写 `""`，同文照常写回；姓名槽译名为空时回退写回源姓名|
|其余未完成状态|保留底稿目标行原样（含底稿原有非空译文或原 `""` 空占位，不回填原文）|

## 槽位写回与编解码

- **执行入口**：正式包先阅读检查包内写回脚本源码后再执行；旧版迁移包无内置脚本，结合底稿与定位字段直接按 `file` 分组写回（无待译条目的底稿原样保留）。
- **行级基准与保真**：
  - `LABEL` 块保留目标行缩进，以模板注释行（剥 `# `）为代码基准替换目标槽位，完整保留 `with PushMove("x")`、`(cb_name="mr")` 等尾随参数。
  - `STRINGS` 块直接在目标 `new` 行替换第 1 个字面量。
  - 未改动槽位尽量保留原源码切片（如 `r"..."` 或原引号风格）；非目标块、`translate <lang> python:` 与注释模板行保持原样。
- **双轨编解码**：
  - **正文（Ren’Py 语义）**：解码普通串时先将连续空格与换行折叠为单个空格，再单次解释 `\n`、`\{`、`\[`、`\%`、`\uXXXX`（`r"..."` 不折叠也不反转义）；写回普通双引号时转义 `\`、`"`、`\n`，**连续空格从第 2 个起写作 `\ `**，控制符与行分隔符转 `\uXXXX`。
  - **姓名（Python 语义）**：按 Python 字面量编解码（不做空格折叠）；括号相邻拼接姓名如 `("Al" "ice")` 写回时首串写译名、其余置 `""`，保持字面量数量不变。

## 读回核对

写出后重新解析全部产出的 `.rpy`，逐项核对：

- 已完成槽位取值正确，未完成行与非目标块未变，无未闭合引号或缩进错位。
- 同语言 `strings` 块的 `old` 键跨文件不冲突。

# 交付说明

- **还原目录与后缀**：多文件包按 `files/` 中的相对路径输出完整 `.rpy` 目录树，便于直接放回 `game/tl/<lang>/`；早期单文件迁移包去掉 `.generic`（及迁移避让后缀）恢复为 `.rpy`。
- **范围披露**：如有跳过块、缺失定位无法自动写回的旧条目或需实机复核的特殊语法行，交付时如实说明。
