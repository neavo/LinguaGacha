---
name: livemaker
description: 翻译、审校、分析、修改 LiveMaker 游戏前必须加载
---

内置解析器不识别 LiveMaker 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能提供 LiveMaker 在各阶段的方法；跨代码页运行时兼容（`winmm.dll` 代理、`activeCodePage` 清单与实机排障）按需读取 `references/runtime-compat.md`。

# 来源调查

## 目录与发行形态

先确认目标目录的发行形态，再确定归档入口与交付形态：

|形态|目录特征|归档入口与处理原则|
|---|---|---|
|自包含单 EXE|体积较大的主程序 `.exe`（尾部含 `lv` 归档索引）+ 同级 `live.dll`|直接打开主程序 `.exe` 读取 VF 归档，交付时重打包同形态 `.exe`|
|外置归档 / 安装包|较小主程序 `.exe` + 外置 `game.dat`（或分卷 `.dat`）+ 常见 `Install.exe`、`install.dat`、`.ext`|以 `game.dat` 为归档入口并保持原外置形态交付，不改封为单文件 EXE|
|随附说明文档|根目录或子目录中的 `.txt`（常见 `CP932` 编码）|核验解码无乱码后按内置文本独立导入，不放入游戏通用包|
|运行库与存档|`live.dll`、`save.dat` 等|原样保留，不处理|

外置归档与安装包形态须额外核对：

- `.ext` 是分卷归档索引（配对同名 `.dat` 及 `.001` 等分卷），不是数据本体。不得将 `game.dat` 改名为 `<主程序名>.ext`，否则启动报 `Install game again.`。
- **未安装态安装包前置核验**：源目录同时存在 `Install.exe` 与 `install.dat` 时，导出前必须核验 `install.dat` 是否处于未安装态（常见 `is108` 头内含已安装/免光盘标记位与原 `game.dat` 64 位字节数；未安装态会扫描光驱报 `Insert a disk.`，改动 `game.dat` 后运行 `Install.exe` 可能校验失败）。通过反汇编确认主程序实际读取偏移后，同步生成免光盘版 `install.dat` 一并交付，不等实机报错再返工。

## 文本来源

VF 归档与主程序内的候选文本分布在以下位置：

|来源|内容|提取原则|
|---|---|---|
|`.lsb` 的 `TextIns`（`LNSTextBlock`）|主线对白、旁白与提示（底层为 `TWdChar` 逐字节点）|提取正文文本块，核对是否含未进入主流程的废弃脚本；注音存在 `TpWord.decorators[].ruby`，不在 `text` 属性中|
|`.lsb` 的 `TextSelectionMenu` 与纯文字选单|剧情分支与功能选项|提取菜单项并关联分支判断；`get_menus()` 抛 `NotSelectionMenuError` 时不可一律跳过，须检查是否用 `AddArray` 构建了纯文字选单，区分 `.lpm` 图像热区与控制块|
|系统脚本（常见 `ノベルシステム\`）与界面串|右键系统菜单、设置页、存读档与退出确认弹窗|覆盖 `Calc`、`If`/`Elseif`、`SetProp`、`VarNew`、`Call.Params`（`LiveParserArray`，常承载确认弹窗标题与正文）及 `Caption`/`Button` 等控件的 `PR_TEXT`；动态菜单变量从 `AddArray` 消费点反向追踪，不靠手写关键词白名单或频次截取|
|`live.lpb`|窗口标题、退出确认等引擎级提示，以及 `StatusFontName` 等配置|仅提取可见提示文本；修改时禁止整档重序列化|
|辅助文本表（如 `グラフィック\名前\名前.TXT`）|历史记录说话人名表等（常见 `CP932 图名\t显示名\n`）|仅提取显示列，保留列 1 的 `CP932` 资源名与原行尾格式|
|主程序 PE 原生菜单资源|窗口顶部原生菜单（如有，常见 `終了 / 画面切替`）|默认保留原文；使用 `winmm.dll` 代理时注意保护其不被盲目转码破坏|
|`.gal`、`.lpm`、`.lmt`、`.lcm`、`.cur`、音视频与空 `.txt`|图像、热区布局、动作配置与媒体素材|默认原样保留；仅用户明确要求处理图中文字时按 `image` 另行评估|

### 显示值、内部键与拼接标点

提取系统菜单、`Calc` 与 `Call.Params` 字面量前，先核对对应脚本的消费代码：

- **键值分离式菜单**：显示名在独立数组（如 `システムメニュー項目名`），内部条件分支另查键值数组（如 `システムメニュー項目値`）。可只译显示名数组，但译文须严格保持项数、分隔符与索引顺序一致。
- **显示即判断键式菜单**：文字同时出现在菜单拼装与 `Jump`/`If`/`Elseif` 比较中。只改显示不改判断会导致点击无反应；须联动同步定义与全部比较处，或保持原值。
- **严禁改动的内部标识**：归档路径、对象名（如 `"メッセージボックス"`、`"システムメニュー"`）、变量名、标签名与动态变量表达式必须保留原 `CP932` 字节。
- **与译文同屏拼接的纯标点片段**：如 `"『"`、`"【"`、`"】"`、`"%】"` 等独立全角标点，即使无需意译也须纳入写回转为目标编码；保留 `CP932` 字节与译文同屏混拼会产生乱码（例如 `CP932` 的 `『`/`【`/`】` 在 `CP936` 下分别显示为 `亀`/`亂`/`亃`）。

# 导入准备

## 单包、底稿与补丁固化

- **合并单包与扁平路径**：同一 VF 归档内的全部可译 `.lsb`、`live.lpb` 与辅助文本表封装进同一个 `.generic` 通用包，确保一次写回产出完整目标归档；资产 `file_path` 使用扁平名称（不重复嵌套源目录名），避免交付目录套娃。
- **底稿冻结粒度**：小体积归档可整档冻结；中大型归档（几十到数百 MB）只冻结受影响的 `.lsb`、`live.lpb` 与辅助表原件进 `.generic` 包，并将原 `.exe` 或 `game.dat` 路径记入工程知识「本地路径」，写回脚本默认产出补丁散件，传入原归档路径时执行完整无损重打包。
- **依赖与兼容补丁固化**：通过 `@lg/uv` 声明 `pylivemaker`（如 `pylivemaker>=1.2.1`）。若游戏需要 `winmm.dll` 代理或免光盘 `install.dat` 补丁，将其源码、构建参数或偏移规则一并固化进 `.generic` 包或 `project-knowledge.md`，避免清理 `work/` 后重导出丢失。

## `pylivemaker` 解析与写回硬约束

使用 `pylivemaker` 解析、替换与重打包时，必须遵守以下 6 条约束：

1. **关键 API 契约**：
   - 调用 `LMScript.from_lsb(raw, call_name=info.name)` **必须传入 `call_name`**，否则 `get_text_blocks()` / `get_menus()` 报 `NotImplementedError`；空 `.lsb`（`len(lsb.commands) == 0`）先判空再调用，避免 `KeyError(0)`。
   - `get_text_blocks()` 默认即按 `run_order` 返回 `(bid, block)` 二元组；`replace_text_blocks([(bid, str), ...])` 与 `replace_menu_choices([(cid, str), ...])` 均传元组序列，不传 `dict`。
   - `BaseCommand` 是 `Mapping` 而非 `dict`（用 `cmd["字段"]` 或 `cmd.args`）；`Call.Params`（`LiveParserArray`）不可下标，须 `list(v)` 访问；`Param` 与 `LiveParser` 在 `livemaker.lsb.core`，`NotSelectionMenuError` 在 `livemaker.lsb.menu`。
2. **双编码隔离（4 入口统一封装）**：
   - `pylivemaker` 在 `TWdChar.__init__`、`_TWdCharAdapter._encode`/`_decode`（2 字节大端整数，ASCII 高字节为 `0x00`）、`BaseTranslatable.text` setter 与 `construct.StringEncoded._encode` 处写死了 `cp932`。
   - 严禁将 `construct.StringEncoded._encode` 全局切为目标编码（会错编未改动的日文路径、对象名与变量名）。优先使用自定义 `str` 子类（如 `TargetStr(str)`）在 `StringEncoded._encode` 按类型分流，且仅对实际改动的指令/参数打标记，不按字面值全脚本广撒网。
   - 覆写 `TWdChar.__init__` 时**必须调用 `super(TWdChar, self).__init__(**kwargs)`、执行 `self._keys.update(("ch", "decorator"))` 并赋值 `self.ch` 与 `self.decorator`**，否则会报属性缺失或 `to_lsb()` 报 `SelectError`；读入未改动的原日文块时须宽容非目标编码字符，仅对输出译文执行清洗与编码。将 4 入口 patch 封装为单一辅助函数供写回与读回复用。
3. **`BaseTranslatable.text` 保持 `list[str]`**：
   - `BaseTranslatable.text` 的 getter 为 `"\n".join(self._text)`。放行目标编码覆写 setter 时必须存入 `text.splitlines()`，严禁把 `str` 直接赋给 `self._text`（否则会把菜单项按单字拆行）。
4. **选项分支联动同步与孤儿注音清理**：
   - `LMScript.replace_menu_choices()` 内部调用的 `menu.save_choices()` 在动态 `AddArray` 穿插时会发生 `choice.target_index` 漂移而漏改分支比较，且 `splitlines()` 会使传入的 `TargetStr` 退化为普通 `str`。修改选项前须记录 `orig -> new` 映射，调用后对对应菜单项及同 `.lsb` 中含 `選択値`/`最終選択値` 比较的 `Jump`/`If`/`Elseif` 字面量同步替换为 `TargetStr(new)`。
   - `replace_text_blocks()` 会让整块字符继承首字符的 `decorator` 下标，使局部注音对应的 `TDecorate` 变为 `count == 0` 孤儿项。写回后必须清理孤儿 `TDecorate`（仅移除末尾未引用项，或同步重映射全部剩余字符的 `decorator` 下标），不得造成索引错位。
5. **`live.lpb` 原地替换**：
   - 严禁使用 `livemaker.lpb.LMProject.to_lpb()` 写回（会静默丢弃末尾数千字节未解析配置）。扫描与修改直接对原始字节做 `uint32 LE` 长度前缀 Pascal 字符串的逆序原地替换，其余字节逐字节保留，无需导入 `LMProject`。
6. **`LMArchive` 重打包与压缩类型重映射**：
   - **未改动成员**：用 `src.read(info, decompress=False)` 配合 `dst.writebytes(info, raw, skip_checksum=True)` 无损透传原始压缩流，保留 `compress_type`、`unk1`、`encrypt_flag` 与原 `checksum`。
   - **已改动成员**：`LMArchive.write()` 遇到 `LMCompressType.ENCRYPTED_ZLIB (3)` 不会压缩却把头标为 `3`，读回必炸 `UnsupportedLiveMakerCompression: Error -3`。调用 `write()` 时**必须重映射** `ENCRYPTED_ZLIB`/`ZLIB` → `LMCompressType.ZLIB`、`ENCRYPTED`/`NONE` → `LMCompressType.NONE`，并保留 `unk1`（LiveMaker 原生读取未加密成员，无需重新加密）。
   - **自包含 EXE 参数**：`LMArchive(out_exe, mode="w", exe=stub_path, version=src.version)` 的 `exe` **必须传入已落盘 PE stub 文件路径**（不可传 `bytes`），并沿用原 `src.version`。

# 原稿与条目

- **阅读顺序与身份**：`lsb.get_text_blocks()` 默认即按 `run_order` 输出，显著优于物理顺序；遇分支跳序时结合 `Jump`/`Label` 整理真实剧情顺序。同脚本多分支中同文不同 `TextIns` 须绑定 `block_id` 定位。
- **翻页等待标记**：标题页或事件间的 `<PG>` 属于翻页/等待推进标记，不是漏提取文本。
- **拼接语境**：前后拼接动态变量的 UI 碎片（如 `1 + @ParamStr[1] ++ "番にセーブします"`）在私有定位说明中注明前后变量位置，避免批译产出倒装语序。
- **结构保真**：
  - 逗号分隔的菜单显示数组须保持项数、分隔符与顺序完全一致。
  - `Calc` 与弹窗显示串中的 `\r\n` 须原样保留，不得压成 `\n`。
  - 字符串内嵌的动态变量与数组表达式原样保留。
  - 纳入转码的纯标点拼接片段导入后常被规则标为 `RULE_SKIPPED`，保持原文供写回阶段转为目标编码即可。

# 翻译后检查

译文写入后，对**全部将进入目标归档的条目（含 `RULE_SKIPPED` 透传条目与拼接标点）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|目标编码覆盖|用目标代码页（如简体中文 `cp936`）试编全部入档文本，检出不收录字符（`cp936` 常见表外符号为 `・`、`♡`、`♥`、`♪`、`〜` U+301C 与零宽空格；`―`/`～`/`…`/`★` 原生可编）|映射为目标编码原生等价字符；写回脚本遇未覆盖表外字符必须直接报错，禁止静默替换为 `?`|
|原稿注音线索|直接检查原稿 `.lsb` 中 `TpWord.decorators[].ruby`（不依赖条目 `src` 正文正则，因 `LNSTextBlock.text` 不含注音）|确认角色双关注音与称谓语义，补充必要译法修正|
|菜单结构与分支联动|核对逗号分隔菜单数组项数与顺序，检查同一菜单内是否存在同义撞车|修复错位项数，消除联动菜单的同义碰撞|
|换行与内部表达式|比对 `Calc`/弹窗条目的 `\r\n` 换行符及内嵌变量/数组表达式|恢复被压平的 `\r\n` 与误译的变量表达式|

# 写回与验证

## 1. 归档重打包与两阶段机械核对

外置目录含 `Install.exe` + `install.dat` 时，随归档重打包同步核对并产出免光盘版 `install.dat`。写回完成后，严格按两阶段做机械核对：

1. **阶段 1（未 patch `StringEncoded._decode`）**：在默认 `CP932` 下打开输出归档，核对成员清单、全部未改动成员原始压缩流 SHA-256 及单 EXE 的 PE stub 哈希，并取出已改动成员原始字节。**严禁在打开 `LMArchive` 前全局覆写 `StringEncoded._decode`**，否则归档目录内 `CP932` 日文成员名乱码导致索引错位。
2. **阶段 2（挂载全部 4 个读回入口）**：同步覆写 `_TWdCharAdapter._decode`、`TWdChar.__init__`、`BaseTranslatable.text` setter 与 `construct.StringEncoded._decode` 后读回 `.lsb` 与辅助表，逐项核对：
   - 混存 `CP932` 内部标识与目标编码译文的 `.lsb`，不可依赖「先试 `cp932` 失败再试目标编码」（`construct` 抛 `construct.StringError` 而非 `UnicodeDecodeError`，且 `CP932`/`CP936` 字节大量重叠会静默误解）；应以无损单字节 `latin1` 读回，再分别按目标编码与 `CP932` 字节核验译文与内部标识；
   - 全部已译选项对应的 `選択値` 跳转/条件比较已同步且 **0 断裂**；
   - 孤儿 `TDecorate`（`count == 0`）已清理且剩余 `decorator` 下标无错位；
   - `live.lpb` 目标串按 `uint32 LE` 精确替换，非目标字节逐字节一致且无截断。

## 2. 运行时兼容门禁（跨代码页必做）

静态机械核对通过仅证明归档结构完好，不代表游戏能在目标系统正常启动或显示文字。

- 目标编码与原版 `CP932` 不同时（如简体中文 `CP936`），**必须读取 `references/runtime-compat.md`** 执行主程序 PE 与字体静态初筛。
- LiveMaker 在原生简体中文 Windows（`ACP = 936`）与 UTF-8 Windows（`ACP = 65001`）下均普遍触发 `EnumFontsA` 缺 CP932 字体别名或硬编码 `932`/`SHIFTJIS_CHARSET` 故障。**跨代码页翻译默认须按 `references/runtime-compat.md` 随主程序同级构建并交付 32 位 `winmm.dll` 代理补丁**；仅当静态初筛无日文字体/代码页硬编码**且**完成下方四处界面实机核验确认无乱码与无菜单异常时，才可省略。
- 完成 `winmm.dll` 或免光盘 `install.dat` 构建并核验后，将其源码、构建参数或偏移规则同步回包固化（`files.replaces`）或记入 `project-knowledge.md`，避免清理 `work/` 后重导出丢失。

## 3. 实机对照与四处界面核验

LiveMaker 不同文字区域走不同渲染路径，进程存活或正文正常均不能推导全界面正常：

- **四处界面分别核验**：在独立副本目录中分别确认：① 窗口标题栏与顶部原生菜单；② 启动加载与标题菜单（含按钮响应）；③ 剧情正文与分支选项；④ 右键系统菜单、状态栏与存读档/退出弹窗。后台抓图使用 `PrintWindow(..., PW_RENDERFULLCONTENT)`，不用 `BitBlt`（避免抓到前景窗口）。
- **异常先做原版对照**：遇启动报错、无菜单按钮或卡死时，先将未修改原版置于纯 ASCII 路径做同环境对照，再按 `references/runtime-compat.md`「实机排障协议」定位根因。

# 交付说明

每次交付都说明安装方式、目录形态与配套组件：

- 交付产物扁平放在译文根目录（不嵌套多余游戏目录名）；安装前先备份原游戏目录，按原发行形态覆盖至游戏副本（自包含单 EXE 覆盖主程序；外置形态覆盖 `game.dat` 并保留原 `live.dll`、可执行程序等未改运行依赖）。
- 附带了 `winmm.dll` 代理补丁、免光盘 `install.dat` 或 `.exe.manifest` 清单时，明确说明须与主程序置于同一目录且不可遗漏。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|外置安装包交付了免光盘 `install.dat` 或修改了 `game.dat`|直接启动主程序即可，不要在替换 `game.dat` 后重新运行原版 `Install.exe`|
|因用户明确指定或环境受限，未附带 `winmm.dll` 代理补丁或未完成全部四处界面实机核验|明确提示在中文或 UTF-8 Windows 下仍存在较高豆腐块、乱码或无菜单风险，须实机核验全部四处界面|
|使用了 `ja-JP` 的 `activeCodePage` 清单|仅 Windows 11 有效，且游戏目录路径不得含 `CP932` 无法表示的字符（建议使用纯英文路径）|
|未处理原生顶部菜单（如 `終了 / 画面切替`）、贴图文字或兼作逻辑键的界面项|说明这些区域仍显示原文|
