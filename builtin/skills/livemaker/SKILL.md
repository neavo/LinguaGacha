---
name: livemaker
description: 翻译、审校、分析、修改 LiveMaker 游戏前必须加载
---

内置解析器不识别 LiveMaker 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖单 EXE 与外置归档形态，跨代码页默认走「**`pylivemaker` 双编码隔离写回 + 32 位 `winmm.dll` 代理（0 字节改主程序）+ 私有校准 `LGBaseFont-LM.ttf`**」路线。

跨代码页通用原则、32 位代理构建通则与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；LiveMaker 专属四层故障面、Delphi IAT 挂钩与异常定位细则按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 目录与发行形态

先确认发行形态，再决定归档入口与交付形态：

|形态|目录特征|归档入口与处理原则|
|---|---|---|
|自包含单 EXE|体积较大的主程序 `.exe`（尾部含 `lv` 归档索引）+ 同级 `live.dll`|直接打开主程序 `.exe` 读取 VF 归档，交付时重打包同形态 `.exe`|
|外置归档 / 安装包|较小主程序 `.exe` + 外置 `game.dat`（或分卷 `.dat`）+ 常见 `Install.exe`、`install.dat`、`.ext`|以 `game.dat` 为归档入口并保持外置形态交付，不改封为单文件 EXE|
|随附说明文档|根目录或子目录 `.txt`（常见 `CP932`）|核验解码无乱码后按内置文本独立导入|
|运行库与存档|`live.dll`、`save.dat` 等|原样保留|

外置归档与安装包形态必核两项：

- `.ext` 是分卷归档索引（配对 `.dat`/`.001`），不可把 `game.dat` 改名为 `<主程序名>.ext`，否则报 `Install game again.`。
- **未安装态 `install.dat` 前置核验**：源目录同时存在 `Install.exe` 与 `install.dat` 时，导出前核验 `install.dat` 是否处于未安装态（常见 `is108` 头含已安装/免光盘标志与原 `game.dat` 64 位字节数；未安装态会扫光驱报 `Insert a disk.`）。确认主程序读取偏移后同步生成免光盘版 `install.dat` 一并交付。

## 文本来源

|来源|内容|提取原则|
|---|---|---|
|`.lsb` 的 `TextIns`（`LNSTextBlock`）|主线对白、旁白与提示（底层为 `TWdChar` 逐字节点）|提取正文文本块，排除未入主流程的废弃脚本；注音存在 `TpWord.decorators[].ruby`，不在 `text` 属性中|
|`.lsb` 的 `TextSelectionMenu` 与纯文字选单|剧情分支与功能选项|提取菜单项并关联分支判断；`get_menus()` 抛 `NotSelectionMenuError` 时检查是否用 `AddArray` 构建纯文字选单，区分 `.lpm` 图像热区|
|系统脚本（如 `ノベルシステム\`）与界面串|右键系统菜单、设置页、存读档与退出确认弹窗|覆盖 `Calc`、`If`/`Elseif`、`SetProp`、`VarNew`、`Call.Params`（`LiveParserArray`）及控件 `PR_TEXT`；动态菜单变量从 `AddArray` 消费点反向追踪|
|`live.lpb`|窗口标题、退出确认等引擎级提示与配置|仅提取可见提示文本；写回禁止整档重序列化|
|辅助文本表（如 `グラフィック\名前\名前.TXT`）|历史记录说话人名表（常见 `CP932 图名\t显示名\n`）|仅提取显示列，保留列 1 的 `CP932` 资源名与原行尾|
|主程序 PE 原生菜单资源|顶部原生菜单（如 `終了 / 画面切替`）|默认保留原文；`winmm.dll` 代理须保护其不被盲目转码破坏|
|`.gal`/`.lpm`/`.lmt`/`.lcm`/`.cur`、音视频与空 `.txt`|图像、热区布局、动作配置与媒体|默认原样保留|

### 显示值、内部键与拼接标点

- **键值分离式菜单**：显示数组与键值数组分离时，只译显示数组并保持项数、分隔符与索引顺序完全一致。
- **显示即判断键式菜单**：文字同时出现在菜单拼装与 `Jump`/`If`/`Elseif` 比较中时，联动同步定义与全部比较处，或保留原值。
- **严禁改动的内部标识**：归档路径、对象名（如 `"メッセージボックス"`）、变量名、标签名与动态变量表达式必须保留原 `CP932` 字节。
- **同屏拼接纯标点**：`"『"`、`"【"`、`"】"`、`"%】"` 等独立全角标点即使无需意译，也须纳入写回转为目标编码，避免与目标编码译文同屏混拼乱码（例如 `CP932` 的 `『`/`【`/`】` 在 `CP936` 下会显示为 `亀`/`亂`/`亃`）。

# 导入准备

## 共享原语、底稿冻结与依赖固化

字体校准与 32 位 `winmm.dll` 代理脚手架复用 `generic-package` 零外部依赖模块，封包时拷入 `work/pkg/`：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
```

- **合并单包与扁平路径**：同一 VF 归档内全部可译 `.lsb`、`live.lpb`、辅助文本表及 `winmm.dll` 专属 `hooks.c` 封装进**单个扁平 `.generic` 包**。
- **底稿冻结粒度**：小体积归档可整档冻结；中大型归档仅冻结受影响成员，原 `.exe` 或 `game.dat` 路径记入工程知识「本地路径」。
- **依赖与字体边界**：通过 `@lg/uv` 声明 `pylivemaker>=1.2.1`；绝不把 21 MB `LGBaseFont-*.ttf` 塞进 `.generic`，导出时从只读 `ws.fontsDirectory` 经 `calibrateTtfFont(..., { familyName: "LGBaseFontLM" })` 现场生成 `LGBaseFont-LM.ttf`。

## `pylivemaker` 解析与写回硬约束

1. **关键 API 契约**：
   - `LMScript.from_lsb(raw, call_name=info.name)` **必须传 `call_name`**；空 `.lsb`（`len(lsb.commands) == 0`）先判空再调用。
   - `replace_text_blocks([(bid, str), ...])` 与 `replace_menu_choices([(cid, str), ...])` 传元组序列，不传 `dict`。
   - `BaseCommand` 是 `Mapping`（用 `cmd["字段"]` 或 `cmd.args`）；`Call.Params` 须 `list(v)` 访问；`Param`/`LiveParser` 在 `livemaker.lsb.core`，`NotSelectionMenuError` 在 `livemaker.lsb.menu`。
2. **双编码隔离（4 入口统一封装）**：
   - `pylivemaker` 在 `TWdChar.__init__`、`_TWdCharAdapter._encode`/`_decode`（2B 大端整数，ASCII 高字节 `0x00`）、`BaseTranslatable.text` setter 与 `construct.StringEncoded._encode` 处写死了 `cp932`。
   - 严禁将 `construct.StringEncoded._encode` 全局切为目标编码（会错编未改动的日文路径与对象名）；使用自定义 `TargetStr(str)` 子类按类型分流，仅对实际改动的指令/参数打标记。
   - 覆写 `TWdChar.__init__` 必须调 `super(TWdChar, self).__init__(**kwargs)`、执行 `self._keys.update(("ch", "decorator"))` 并赋值 `self.ch` 与 `self.decorator`。4 入口 patch 封装为单一辅助函数供写回与读回复用。
3. **`BaseTranslatable.text` 保持 `list[str]`**：覆写 setter 必须存入 `text.splitlines()`，严禁把 `str` 直接赋给 `self._text`。
4. **选项分支联动与孤儿注音清理**：
   - 修改选项前记录 `orig -> new`，调用 `replace_menu_choices()` 后对同 `.lsb` 中含 `選択値`/`最終選択値` 比较的 `Jump`/`If`/`Elseif` 字面量同步替换为 `TargetStr(new)`（防 `AddArray` 导致 `choice.target_index` 漂移与 `splitlines()` 退化 `TargetStr`）。
   - `replace_text_blocks()` 后必须清理 `count == 0` 的孤儿 `TDecorate`（移除末尾未引用项或同步重映射剩余 `decorator` 下标）。
5. **`live.lpb` 原地替换**：严禁调 `LMProject.to_lpb()`（会丢弃末尾数千字节配置）；直接对原始字节做 `uint32 LE` 长度前缀 Pascal 串的逆序原地替换。
6. **`LMArchive` 无损重打包**：
   - 未改成员用 `src.read(info, decompress=False)` + `dst.writebytes(info, raw, skip_checksum=True)` 无损透传压缩流；
   - 已改成员调用 `write()` 时必须把 `ENCRYPTED_ZLIB` → `LMCompressType.ZLIB`、`ENCRYPTED` → `LMCompressType.NONE` 并保留 `unk1`；
   - 自包含 EXE 的 `LMArchive(out_exe, mode="w", exe=stub_path, version=src.version)` 必须传已落盘 PE stub 文件路径（不可传 `bytes`）。

# 原稿与条目

- **阅读顺序与身份**：`lsb.get_text_blocks()` 默认按 `run_order` 输出；同脚本多分支同文不同 `TextIns` 绑定 `block_id` 定位；`<PG>` 为翻页等待标记，不是漏提文本。
- **拼接语境与结构保真**：前后拼接变量的 UI 碎片在定位说明中注明变量位置；逗号分隔菜单数组保持项数与顺序一致；`Calc` 与弹窗中的 `\r\n` 严禁压成 `\n`；纳入转码的拼接标点常被标为 `RULE_SKIPPED`，保持原文供写回转码。

# 翻译后检查

译文写入后，对**全部将入档的条目（含 `RULE_SKIPPED` 透传项与拼接标点）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|目标编码与字体覆盖|用目标代码页（如 `cp936`）试编全部入档文本（`cp936` 常见表外符号为 `・`、`♡`、`♥`、`♪`、`〜` U+301C 与零宽空格；`―`/`～`/`…`/`★` 原生可编）；用全字符集试跑 `verifyCalibratedTtf(..., { familyName: "LGBaseFontLM", requiredChars })`|映射表外符号为目标编码等价符，遇未覆盖字符直接抛错；确保 `cmap` 0 缺字|
|原稿注音线索|直接查原稿 `.lsb` 的 `TpWord.decorators[].ruby`|核对双关注音与称谓语义，补充译法修正|
|菜单结构与分支联动|核对逗号分隔菜单项数与顺序，排查同菜单内同义碰撞|修复错位项数与同义撞车|
|换行与内部表达式|比对 `Calc`/弹窗 `\r\n` 及内嵌变量/数组表达式|恢复被压平的 `\r\n` 与受损表达式|

# 写回与验证

## 1. 独立重建与两阶段机械核对

脱离 `work/` 独立重建目标归档、`LGBaseFont-LM.ttf`、32 位 `winmm.dll`（及必要时的免光盘 `install.dat`），按两阶段做机械核对：

1. **阶段 1（未 patch `StringEncoded._decode`）**：在默认 `CP932` 下打开输出归档，核对成员清单、未改动成员原始压缩流 SHA-256 与单 EXE 的 PE stub 哈希；严禁在打开 `LMArchive` 前全局覆写 `StringEncoded._decode`。
2. **阶段 2（挂载全部 4 个读回入口）**：混编 `.lsb` 不可靠「先试 `cp932` 再试目标编码」（`construct` 抛 `construct.StringError` 而非 `UnicodeDecodeError`，且 `CP932`/`CP936` 字节大量重叠会静默误解），须以无损 `latin1` 读回并分别按目标编码与 `CP932` 字节核验译文与内部标识；断言全部选项分支跳转 0 断裂、孤儿 `TDecorate` 已清理、`live.lpb` 非目标字节零污染，且 `verifyCalibratedTtf(outFont, { familyName: "LGBaseFontLM", requiredChars })` 通过。

## 2. 运行时兼容门禁与四处界面核验

跨代码页写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，默认随主程序同级构建交付 32 位 `winmm.dll` 代理与校准字体 `LGBaseFont-LM.ttf`。

在独立副本目录分别核验四处界面：① 窗口标题栏与顶部原生菜单；② 启动加载与标题菜单（含按钮响应）；③ 剧情正文与分支选项（命中 `LGBaseFontLM`、无豆腐块、无剃头）；④ 右键系统菜单、状态栏与存读档/退出弹窗。异常先做原版同环境对照；实机修复须经 `files.replaces` 回包固化后再独立重建。

# 交付说明

每次交付都明确说明安装方式、目录形态与配套组件：

- 交付产物扁平放在译文根目录；安装前先备份原游戏目录，按原发行形态覆盖（单 EXE 覆盖主程序；外置形态覆盖 `game.dat` 并保留 `live.dll` 等未改依赖）。
- 明确说明 **`winmm.dll`、`LGBaseFont-LM.ttf`（及按需附带的免光盘 `install.dat`）必须与主程序置于同一目录**，**无需安装系统字体、无需挂载日语转区（LE/LR）**，直接双击原主程序运行。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|交付了免光盘 `install.dat` 或修改了 `game.dat`|直接启动主程序即可，不要在替换 `game.dat` 后重新运行原版 `Install.exe`|
|因用户明确拒用代理 DLL 或环境受限未完成全部四处实机核验|明确提示中文或 UTF-8 Windows 下存在较高缺字、乱码或无菜单风险，须实机核验四处界面|
|未处理原生顶部菜单（如 `終了 / 画面切替`）、贴图文字或兼作逻辑键的界面项|说明这些区域保持原文|
