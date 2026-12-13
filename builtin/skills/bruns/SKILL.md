---
name: bruns
description: 翻译、审校、分析、修改 Bruns 引擎游戏前必须加载
---

内置解析器不识别 Bruns 引擎（Ultramarine / `libscr.dll`）游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 2007（VC80 纯点阵）至 2012（VC90 点阵 + GDI）全世代，默认走「双通道编码分流 + 全在用字符统一基线重绘」零 DLL 路线。编码管线机理、重绘铁律、可选 32 位 `winmm.dll` 代理边界与实机排障协议按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 部署形态、主配置与容器识别

内置扫描通常只会命中 `args.txt`、动画帧索引 `parts/stream/*/index.txt` 或外置 `.txt`，**不可仅凭内置扫描结果判定材料范围**。

1. **先读 `args.txt` 定位主配置**：
   - 检查游戏根目录的 `args.txt` 或 `binary/args.txt`（如 `-workdir .. -loadpath . ms.cfg`），以末参作为主配置文件名（常见 `ms.cfg`、`ams.cfg`、`maj.cfg`，严禁写死 `ms.cfg`）。
2. **记录部署形态**（供后续核对兼容与代理位置）：
   - **根目录 DLL**：薄壳主 `.exe` 与 `libscr.dll`、`umut.dll` 同放根目录。
   - **`binary/` 子目录 DLL**：根目录为 `launch.exe`，实际 `bruns.exe` 与 `libscr.dll`、`umut.dll` 位于 `binary/`。
   - **独立单 EXE**：无 `libscr.dll`/`umut.dll`，引擎静态编入单个主 `.exe`（通常 > 1 MB）。
3. **按魔数识别容器并保留原封装**：
   - 统一经 `detectContainer()` 与 `unpackResource()` 读取，兼容 `EENZ`（zlib + 异或）、`EENC`（仅异或）与明文直通。
   - 早期作品常出现 `ms.cfg` 与 `font/*.bmp` 为 `EENZ`、全部 `scene/*.bso` 为明文 `(a3:` 的混合形态，写回必须保留各文件原封装格式。

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|主配置与 A3 脚本|`<主配置>.cfg`、`scene/*.bso`（解包后均为 `CP932` S-表达式）|与点阵字库强耦合，共同封装进同一个游戏本体 `.generic` 包|
|4bpp 点阵字库|以 `<主配置>.cfg` 中 `:font-0-*`（2007 代 `:font-0-Ns`/`Nl`，2009+ 代 `:font-0-N-32`/`64` 等）声明为准，常见 `font/ff_00..03.bmp`（32px）与 `ff_00l..03l.bmp`（64px），全为 `EENZ`|引擎按 `cell_size >= ta-font-size` 选档，同步冻结受影响的 32/64px 成对图集；严禁直接用图像库打开未解包的 `EENZ`|
|许可协议 RTF|根目录 `eula.rtf`（由脚本 `call-user-func 7002` 加载）|独立封装 `.generic`；按 `\par` 段落级聚合提取，避免按连续 `\'xx` 切片拆碎句子|
|外置说明与许可|根目录 `*.htm(l)`、`COPYING`、纯 `.txt` 说明|纯 `.txt` 核验解码后按内置文本导入；Shift_JIS `*.htm(l)` 独立封装转 `UTF-8`；`COPYING` 保留原件并另出译本（如 `COPYING.zh-CN.txt`）|
|配置、媒体与运行库|`args.txt`、`VERSION`、`parts/stream/*/index.txt`、`save/bruns-system0.dat`、`*.um3`、`image/`、`parts/`、`.dll`/`.exe`|默认原样保留，不作为文本导入；贴图内文字与音视频保持原样|

## A3 脚本与 `*.cfg` 双通道分流

`.bso` 与 `*.cfg` 中，显示文本、Win32 原生弹窗、资源路径与内部标识都在双引号字面量内。**严禁按「含非 ASCII 即提取」盲扫**，必须结合 `scanSexprStrings()` 返回的上下文精确分流：

|来源与上下文|通道 / 归属|提取与防误伤原则|
|---|---|---|
|`.bso` `a3:send-string`（`argIndex === 1`）|点阵通道|必提；同指令符号形态 `clear`/`wait-w`/`wait-e` 不含引号，自然跳过|
|`.bso` `call-user-func` `2031`/`2133`/`4100`/`4201`/`4302`|点阵通道|必提；涵盖选项（`4302` 仅提非空串）、动态 UI 部件（保留尾随全角对齐空格）、选项寄存器与默认存档注释|
|`.bso` `call-user-func 5003`|按寄存器流向分流|先核对目标寄存器最终送入点阵（`2022`/`2133`）还是原生弹窗（`2081`/`7000`），分别归入点阵通道或原生通道|
|`*.cfg` `:parts > string`、`:flowmode > spMap > text1`/`text2`|点阵通道|必提；涵盖存档槽默认字、BGM 曲名与流程图节点；跳过空串、`Version*` 与占位符 `"ダミー"`|
|`*.cfg` `:window-title`、`:product-name`、`:error-message`|Win32 原生通道|必提，**严禁套点阵重映射**；`:author-name` 通常保留原品牌名|
|`.bso` `call-user-func` `2081`/`7000`/`7001`/`7002`（`argIndex === 2`）|Win32 原生通道|必提，**严禁套点阵重映射**；覆盖确认框、提示框、备注输入框与许可窗标题|
|`.bso` `call-user-func` `1008`/`2000`/`2090`/`3003` 与 `7002`（`argIndex === 3`）|排除（资源路径）|一律排除；注意 `7002` 同调用内 `argIndex === 2` 为可译标题、`argIndex === 3`（如 `"eula.rtf"`）为禁译文件名|
|`*.cfg` `:author-key`、`:product-key`、`:mutex-name`、`:font-*-name` 及各类路径键|排除（标识 / 字体）|一律排除；警惕含非 ASCII 的 `"ＭＳ 明朝"`、`"ＭＳ ゴシック"` 与 `"ダミー"`|
|不可达开发调试死脚本|排除（死脚本）|核实未被入口或主流程引用后排除（如 `bruns0001`/`0002`/`9021`/`9999` 中的 `ハニホー！`、`表示されました。`、`テスト`）|

# 导入准备

## 底层原语与自包含打包

全部容器读写、字节级 S-表达式扫描替换、零依赖编码、安全码位规划与 4bpp BMP 校验一律使用 [scripts/bruns.mjs](scripts/bruns.mjs)（零外部依赖），禁止手写第二套 `EENZ` 异或、正则脚本替换或槽位枚举逻辑。

从 `read_skill` 返回的 `base_url` 复制模块到工作目录，封包时随写回脚本一并拷入 `.generic` 包确保离线可恢复：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(new URL("scripts/bruns.mjs", base_url), "work/pkg/bruns.mjs");
```

`bruns.mjs` 导出接口分工如下：

|阶段|导出接口|用途与硬约束|
|---|---|---|
|容器读写|`detectContainer`、`unpackResource`、`packResource`|按魔数识别并无损解包 `EENZ`/`EENC`/明文，强校验解压长度；写回显式传入原 `format` 保真重封|
|扫描与编码|`scanSexprStrings`、`applyBytePatches`、`encodeGbk`、`encodeCp932`、`decodeCp932`、`decodeGbk`|跳过 `;` 注释与引号外 `#\x`，按精确字节区间原地替换（支持同文件混编 GBK 与点阵字节）；遇不可表示字符立即抛错，不静默变 `?`|
|点阵规划|`getBitmapCodeTable`、`allocateBitmapCharset`|动态构建 7,325 格 `CP932 ∩ CP936` 安全码表（剔 `0x8140` 与 10 处碰撞）；默认 `redrawNative: true` 将全部在用非 ASCII 字列入 `redrawList` 统一重绘|
|BMP 字库|`getGlyphGridPos`、`parseFontBmp`、`readGlyphPixels`、`writeGlyphPixels`、`buildFontBmp`|单参数 `getGlyphGridPos(code)` 自动路由 `ff_00..03`；解析校验 118B 4bpp 线性灰度头与几何尺寸，写入统一量化，重建保真头与尾字节实现零改动往返|
|独立校验|`verifyResource`、`verifyFontBmp`、`verifySexprBytes`|脱离写回中间态直接读落盘产物；`verifyFontBmp` / `verifySexprBytes` 内置封装一致性断言，并分别验证非目标格零变动、目标格非全黑、括号引号闭合、字长合规及引号外字节零污染|

## 分包、底稿冻结与依赖固化

- **本体强耦合单包**：将主配置 `*.cfg`、全部含文本的 `.bso` 及受影响的 32/64px 成对 `font/ff_*.bmp` 封装进**单个扁平 `.generic` 包**（如 `game.generic`），保证脚本与字库同批生成、永不失步。
- **严禁将共享 TTF 塞入 `.generic` 包**：写回脚本通过命令行参数接收外部中文字体路径（默认宿主 `ws.fontsDirectory` 下的 `LGBaseFont-Regular.ttf`），避免包体膨胀约 27 MB；随包声明 `@lg/uv` 的 `Pillow` 依赖版本。
- **可选代理源码固化**：若本游戏启用了可选 `winmm.dll` 代理，将精简 `winmm.c` 与 `.def` 一并固化进 `.generic` 包，防止清理 `work/` 后重导出丢失。
- **外置文档拆包**：`eula.rtf`、`*.htm(l)` 与 `COPYING` 各自独立成包（纯 `.txt` 走内置文本导入），不与点阵映射耦合。

# 原稿与条目

- **双通道显式定位**：每条记录的私有定位保存相对路径、原始字节区间 `[contentStart, contentEnd]` 与通道标记（`channel: "bitmap" | "native"`）。**严禁把 Win32 原生通道混入点阵映射**，否则标题与弹窗会显示替身生僻字。
- **保护未译点阵原字**：若有界面点阵串有意保留原文，将其使用的 `CP932` 码位传入 `allocateBitmapCharset()` 的 `reservedCodes`，防止新分配槽位覆写原字格。
- **说话人配对形态**：
  - 同行合写：`"$N[$A名$K]#R正文"`；
  - 跨行紧邻：前条 `"$N[$G名$K]"`、后条正文；
  - 独立名字脚本：如 `brs000101.bso`。
  - 按实际脚本形态配对提取，不用脆弱正则误剥普通标题开头的 `【体験版】`。
- **行内控制符与注音**：
  - 保护 `$0`–`$9`/`$A`–`$K`（21 色，`$K` 复位）、`$N`（段落复位）、`#R`（强制换行）与 `&RA<底文>&RS<注音>&RT`（Ruby 注音）。
  - 普通汉字读音振假名在提取时剥离合并为连续句；仅表达双关或异读的注音保留结构并将底文与注音一并译为目标语言。
- **依赖原生自动折行**：引擎按 `(ta-chars-per-line - 2) * ta-font-size` 自动折行并内置完整中日禁则，**不要**按固定字数硬插 `#R`，仅保留原句段落或版式需要的换行。
- **实体文件名保真**：手册与自述中提及的实际可执行文件或文档名（如 `launch.exe`、主 `.exe`、`体験版について.txt`）保留原名。

# 翻译后检查

译文写入后，对**全部将写回的条目（含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|双通道编码覆盖|点阵通道全部文本（含同行保留角色名、符号前缀与 `RULE_SKIPPED` 透传项）经 `allocateBitmapCharset().encode()` 试编；原生通道经 `encodeGbk()`（或目标系统代码页）试编|修正非 BMP 字符或不可编码字符；写回遇未映射字符直接抛错，严禁静默变 `?`|
|单串长度与 2007 奇点|核对每条待写回字符串解码长度 `<= 2970`；2007 旧版构建额外核对 `!== 1000`|超长条目拆条或收短；2007 版恰好 1000 字时微调标点避开奇点|
|引号与行内控制符|检查译文是否含半角双引号 `"`、失配的 `$A`–`$K`/`$N`/`#R` 或残留日文振假名 `&RA...&RS...&RT`|半角 `"` 改为全角 `“`/`”` 或 `「」`；恢复丢失或错位的颜色与段落标记|
|拼接语序与按钮对齐|复核 `call-user-func 5003` 拼接片段语序（防把 `"No."` 误译为 `"否。"`）与 `2133` 动态按钮尾随全角空格|结合脚本上下文统一拼接语序，补齐按钮对齐所需尾随全角空格|
|配套 RTF 与 HTML|检查 `eula.rtf` 头部已改为 `\ansicpg936`、`\deflangfe2052`、`\fcharset134` 且 `fonttbl` 已替换为中文字体名；检查 `*.htm(l)` 的 `<meta charset="UTF-8">` 与实体文件名|修正 RTF 编码头与字体表（如 `SimSun`/`SimHei`）防弹窗混排；修正 HTML 声明并恢复误译文件名|

# 写回与验证

## 1. 统一重绘、双往返与独立只读门禁

1. **全在用字符统一基线重绘**：
   - 汇总全部点阵通道待写回文本的去重字符 `usedChars`（含 `RULE_SKIPPED` 透传项与同行保留前缀），经 `allocateBitmapCharset(usedChars)` 生成全量 `redrawList`。
   - 按 [runtime-compat.md](references/runtime-compat.md) 的 4 条绘字铁律，经 `@lg/uv` 调用 `Pillow` 同步重绘 `<主配置>.cfg` 声明的受影响图集（32/64px 成对同步），再用 `writeGlyphPixels()`、`buildFontBmp()` 与 `packResource()` 写回。
2. **双往返与独立重建**：
   - 封包前验证零改动逐字节往返与真实中文样例往返（冒烟样例须覆盖 500+ 字或全量槽位，防小样本漏测槽区边界）。
   - 正式交付脱离既有 `work/`，仅凭 `.generic` 底稿与外部共享字体独立重建全部产物。
3. **独立只读门禁**（直接读取最终落盘产物，不复用写回中间态）：
   - 对每个改写的 `ff_*.bmp` 调用 `verifyFontBmp(outBuf, origBuf, { expectedCells })`，断言封装一致、目标格非全黑且非目标格零变动；未改图集传 `expectedCells: []` 或调 `verifyResource(..., { expectUnchanged: true })`。
   - 对每个改写的 `.cfg`/`.bso` 调用 `verifySexprBytes(outBuf, origBuf, { bitmapCodec, isNativeString, legacy2007 })`，断言封装一致、括号引号闭合、字长合规、双通道解码通过及引号外结构字节零污染。
   - **落盘逆向拼句验图**：直接从最终落盘 `EENZ` 字库解出 `ff_00..02.bmp`，按落盘脚本实际字节拼出含原生共用字与新补简体字的完整对白句，经 `ws.emitImage` 肉眼确认同句字号、字重、基线与标点位置完全统一，无裁切无残边。

## 2. 运行时兼容门禁

静态校验通过不代表游戏能在目标系统正确渲染。写回前**必须读取 [runtime-compat.md](references/runtime-compat.md)**，落实：

- 双通道编码分流与全在用统一基线重绘 4 条铁律（严禁在 2009+ 裸改 `:font-0-type 0` 切 GDI）；
- 需兼容 `ACP = 65001`（UTF-8 Beta）、非简中 Windows 或双区运行环境时，按部署形态部署可选 32 位 `winmm.dll` 代理。

## 3. 独立副本实机核验

在独立游戏副本目录中按 [runtime-compat.md](references/runtime-compat.md) 的排障协议免转区直接启动（清档仅删 `save/bruns-system.dat`，**严禁删除 `save/bruns-system0.dat`**），逐项核对：

1. **窗口标题栏与 `7002` 许可弹窗（如有）**：标题栏无乱码，RTF 正文无粗黑/细宋字体混排。
2. **标题菜单与系统弹窗（`2081`/`7000`/`7001`）**：弹窗标题（`:product-name`）与正文均无乱码、无替身生僻字。
3. **正文对白、说话人与实时描边**：同句内原生共用字与简体字大小、粗细、基线完全统一，外缘无描边裁切、同行无字缝粘连、自动折行正常。

- 严禁以静态校验或离线拼图冒充实机通过；实机修复须经 `files.replaces`（继承译文）回包固化，再脱离 `work/` 重新交付。

# 交付说明

每次交付都明确说明安装方式与强配套关系：

- 交付产物扁平放在译文根目录；安装前先备份原游戏目录，按相对路径覆盖 `*.cfg`、`scene/*.bso`、`font/ff_*.bmp`（及随附文档），保留原运行依赖（`libscr.dll`、`umut.dll`、`args.txt`、`save/bruns-system0.dat` 及媒体目录）。
- 明确强调**配置、脚本与 `font/ff_*.bmp` 共用点阵映射，必须成套一起覆盖**，不可只替换单个脚本或字库。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|采用默认零 DLL 方案（原生标题与弹窗按简体中文 `GBK` 写入）|在简体中文 Windows 下直接双击原主程序即可免转区运行（中文目录同样安全）；勿挂日语转区工具（LE/LR）以免原生标题与弹窗乱码|
|附带了可选 32 位 `winmm.dll` 代理|明确放置位置：独立 EXE 或根目录 DLL 放游戏根目录；`launch.exe` + `binary/` 结构必须放入 `binary/` 与 `libscr.dll` 同级|
|存在 `7002` 许可协议弹窗（`eula.rtf`）|弹窗内按钮文案（`同意して続ける`/`同意しない`）位于可执行模块原生对话框资源中，默认保持原样|
|未在 `7001` 存档备注输入框启用 GDI 代理|查看现有译文及默认存档备注正常，但手动键入非 CP932 简体字备注无法被原点阵字库显示|
|存在未处理的贴图文字、音视频、调试死脚本或保留原件的 `COPYING`|如实说明保持原文的区域，以及译本说明文档（如 `COPYING.zh-CN.txt`）的位置|
|受环境限制未完成全部界面实机核验|如实区分已实机确认与仅静态/离线拼图校验的范围，提示首次运行核对未验界面|
