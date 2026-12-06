本文提供独立 Ren’Py `.rpy` 翻译脚本与旧版 `.rpy` 迁移包在各阶段的专项方法，配合主技能 `SKILL.md`（沿用其「控制符与占位符」）及 `generic-package` 使用。

# 来源调查

|材料形态|识别特征|处理入口|
|---|---|---|
|原始 `.rpy` 翻译脚本|独立 `.rpy` 文件或 `game/tl/<lang>/` 目录|调查块结构后按「导入准备」封装为 `.generic`|
|正式 `.rpy` 通用包|含 `source.rpy`、写回脚本、`README.md` 与 `items.json` 的 `.generic` 资产|按包内定位说明处理或写回|
|旧版迁移包|含 `source.rpy` 且 `items.json` 含 `renpy_rpy_ref`、`legacy_template` 或 `legacy_file_type` 的 `.generic` 资产|沿用已有条目，写回按「写回与验证」处理|

## 块边界与配对

- **块划分**：仅 `translate <lang> <label>:` 界定翻译块边界，**跨块不配对**；`strings` 为字符串表块，`python` 为脚本块（跳过），其余 `<label>` 为对白块。
- **注释区分**：`# game/...:行号`（位置注释）与 `# TODO:` 仅提供上下文，不是模板行；对白模板注释行只剥去行首一层 `#` 及一个可选空格。
- **配对规则**：
  - `strings` 块只将 `old "..."` 与紧随其后的 `new "..."` 配对；连续出现多个 `old` 时，未配对的前项跳过，仅配对最后一个待定 `old`。
  - 对白块夹杂无关语句时，按顺序以骨架和正文前字符串数量对齐；不同说话人变量禁止错配。

## 说话人、属性与尾随参数

**顶层字符串才是正文**，位于括号或下标内的字符串属于 `who` 表达式或尾随参数：

|语句形态|示例|姓名槽位与处理|
|---|---|---|
|裸字面量姓名|`"Alice" "Hello"`、`'Alice' "Hello"`、`u'艾丽丝' "Hello"`、`r'A\B' "Hello"`|提取为 `name`（保留引号/前缀对应的槽位）|
|括号相邻拼接|`("Al" "ice") "Hello"`|拼接后提取为 `name`|
|静态包装或 `Character`|`_("Alice") "Hello"`、`Character("Alice", color="#fff", callback=fn) "Hello"`|仅提取第 1 个静态字符串参数，不动 `color=`、`image=`、`callback=` 等参数|
|变量、动态或旁白|`e "Hello"`、`Character(None, ...)`、`Character("expr", dynamic=True)`、`people["Alice"] "Hello"`、`"Hello"`|无姓名槽位（省略 `name`），仅译正文|
|角色立绘属性|`"Alice" happy -sad "Hello"`、`Character("Alice", image="alice") happy "Hello"`、`_("Alice") @ happy "Hello"`|属性位于说话人与正文之间，原样保留，不入姓名或正文|
|旁白尾随关键字|`"Narration" with "transition"`|关键字 `with`、`nointeract`、`id` 属于对白后缀，首串是旁白正文，不误判为姓名|
|尾随函数或回调参数|`with PushMove("x")`、`(cb_name="mr")`、`(multiple=2)`|位于正文之后，其中的字符串属于程序参数，严禁修改且不参与配对计数|

## 过滤与已有译文

- **跳过范围**：空原文、完整资源引用（纯 URL、Base64 data URI 或纯资源路径；含正文的混合句保留）、纯插值 `[var]` 或去掉 `{...}` / `[...]` 后无可见文字的纯控制串；**例外**：以 `{#...}` 或 `{image=...}` 开头保留待译资格。
- **已有译文**：目标行正文非空且与原文不同，**或**姓名槽位已修改（即使正文与原文相同）均视为已翻译；按用户目标跳过已完成行，或全量提取并在提交资产后回填 `dst`、`name_dst` 与 `PROCESSED`。

# 导入准备

按 `generic-package` 封包契约准备 `.rpy` 专属成员：

- **底稿**：原样保存为 `source.rpy`。
- **`items.json`**：每条写 `message` 与可选字符串 `name`（无姓名时省略），私有定位至少记录所属块（`lang`、`label`、`kind`）、模板/目标行号，以及姓名与正文对应的字面量槽位。
- **恢复材料**：随包保存可复用写回脚本与 `README.md`（标明适用技能 `renpy` 含 `references/rpy.md` 与 `generic-package`、编码与槽位约定）；代表样本须覆盖转义引号、连续空格、换行、角色属性与尾随参数。

# 原稿与条目

旧版迁移包的私有定位字段如下：

|字段|定位方式|
|---|---|
|`renpy_rpy_ref`|原 `block`（`lang`、`label`、`kind`）、`pair`（1-based `template_line` / `target_line`）及 `slots`（`NAME`、`DIALOGUE`、`STRING` 对应字面量序号）|
|`legacy_template`|远古版字符串定位，保存原注释模板行文本；`renpy_rpy_ref` 为 `null` 时结合所属块与 `source.rpy` 匹配|
|`legacy_row`|原条目行号（结构化旧版通常等于模板行号）；定位缺失时结合原文与底稿复核|
|`legacy_file_type`|原资产类型（`RENPY_RPY` 或 `NONE`）|

- **旧版槽位核对**：历史 v1 `renpy_rpy_ref.slots` 不识别单引号姓名（如 `'Alice' "Hello"`），`DIALOGUE` 的 `lit_index` 可能少算 `1`；写回旧迁移包时以 `source.rpy` 实查槽位为准，不盲信旧下标。

# 翻译后检查

执行 `SKILL.md`「控制符与占位符」检查，并额外核对：

- 正文中的引号、反斜杠、换行与连续空格能在 Ren’Py 字符串字面量中正确转义且引号闭合。
- 带 `name_dst` 的条目不含破坏说话人语法的字符或非预期换行。

# 写回与验证

消费同一工程版本的 `items/entries.jsonl` 与 `generateFiles()` 写回输入，按 `file_path` 和 `row_number` 对齐：

|条目状态|写回行为|
|---|---|
|`PROCESSED`|按槽位写入最终正文与译名；已完成空译文写 `""`，同文照常写回；姓名槽译名为空时回退写回源姓名|
|其余未完成状态|保留底稿目标行原样（保留底稿已有非空译文或原 `""` 空占位，不回填原文）|

- **行级基准与保真**：
  - `LABEL` 块保留目标行缩进，以模板注释行（剥 `# `）为代码基准替换目标槽位，确保 `with PushMove("x")`、`(cb_name="mr")` 等尾随参数完整保留；`STRINGS` 块直接在目标 `new` 行替换第 1 个字面量。
  - 未改动的槽位尽量保留原源码切片（如 `r"..."` 或原引号风格）；非目标块、`translate <lang> python:` 与注释模板行保持原样。
- **正文与姓名双轨编解码**：
  - **正文（Ren’Py 语义）**：解码普通串时先将连续空格与换行折叠为单个空格，再单次解释 `\n`、`\{`、`\[`、`\%`、`\uXXXX`（`r"..."` 不折叠也不反转义）；写回普通双引号时转义 `\`、`"`、`\n`，**连续空格从第 2 个起写作 `\ `** 防折叠，控制符与行分隔符转 `\uXXXX`。
  - **姓名（Python 语义）**：按 Python 字符串字面量解码与编码（保留连续空格，不做 Ren’Py 空格折叠）；括号相邻拼接姓名如 `("Al" "ice")` 写回时首串写译名、其余置 `""`，保持字面量数量不变。
- **读回核对**：写出后重新解析 `.rpy`，核对已完成槽位取值、未完成行与非目标块未变，且无未闭合引号或缩进错位。

# 交付说明

- **恢复后缀与目录**：正式包去掉末尾 `.generic`，带迁移避让后缀的包（如 `script.rpy_2.generic`）恢复为 `.rpy`；多文件 `tl` 目录按原相对路径组织，便于直接放回 `game/tl/<lang>/`。
- **范围披露**：如有跳过块、缺失定位无法自动写回的旧条目或需实机复核的特殊语法行，交付时如实说明。
