---
name: bruns
description: 翻译、审校、分析、修改 Bruns 引擎游戏前必须加载
---

内置解析器不识别 Bruns 引擎（Ultramarine / `libscr.dll`）游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 2007（VC80 纯点阵）至 2012（VC90 点阵 + GDI）全世代，默认走「**双通道编码分流 + `LGBaseFont` 全在用字符统一基线重绘 4bpp 点阵字库（零 DLL）**」路线，面向简体中文 Windows（`ACP = 936`）免转区直启。

跨代码页通用原则、可选代理构建通则与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；Bruns 专属编码管线、4 条点阵重绘铁律、三种部署形态的可选 `winmm.dll` 落盘规则与实机排障细则按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 部署形态、主配置与容器识别

内置扫描常仅命中 `args.txt`、动画帧索引或外置 `.txt`，**不可仅凭内置扫描判定材料范围**：

1. **先读 `args.txt` 定位主配置**：查根目录 `args.txt` 或 `binary/args.txt`（如 `-workdir .. -loadpath . ms.cfg`），以末参为主配置名（常见 `ms.cfg`/`ams.cfg`/`maj.cfg`，严禁写死 `ms.cfg`）。
2. **记录部署形态**：
   - **根目录 DLL**：薄壳主 `.exe` 与 `libscr.dll`/`umut.dll` 同放根目录；
   - **`binary/` 子目录 DLL**：根目录为 `launch.exe`，实际 `bruns.exe` 与 `libscr.dll`/`umut.dll` 在 `binary/`；
   - **独立单 EXE**：无 `libscr.dll`/`umut.dll`，引擎静态编入单个主 `.exe`（常 > 1 MB）。
3. **按魔数识别容器并保留原封装**：统一经 `detectContainer()` 与 `unpackResource()` 读取，兼容 `EENZ`（zlib + 异或）、`EENC`（仅异或）与明文混合形态，写回保留各文件原封装。

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|主配置与 A3 脚本|`<主配置>.cfg`、`scene/*.bso`（解包后为 `CP932` S-表达式）|与点阵字库强耦合，合入同一个游戏本体 `.generic` 包|
|4bpp 点阵字库|以 `<主配置>.cfg` 的 `:font-0-*`（2007 代 `:font-0-Ns`/`Nl`，2009+ 代 `:font-0-N-32`/`64`）声明为准，常见 `font/ff_00..03.bmp`（32px）与 `ff_00l..03l.bmp`（64px），全为 `EENZ`|引擎按 `cell_size >= ta-font-size` 选档，同步冻结受影响的 32/64px 成对图集；严禁直接用图像库打开未解包的 `EENZ`|
|许可协议 RTF|根目录 `eula.rtf`（由 `call-user-func 7002` 加载）|独立封包；按 `\par` 段落聚合提取，避免按 `\'xx` 切片拆碎句子|
|外置说明与许可|根目录 `*.htm(l)`、`COPYING`、纯 `.txt` 说明|纯 `.txt` 核验后按内置文本导入；`*.htm(l)` 独立封装转 `UTF-8`；`COPYING` 留原件并另出译本|
|配置、媒体与运行库|`args.txt`、`VERSION`、`parts/stream/*/index.txt`、`save/bruns-system0.dat`、`*.um3`、`image/`、`parts/`、`.dll`/`.exe`|默认原样保留|

## A3 脚本与 `*.cfg` 双通道分流

`.bso` 与 `*.cfg` 的显示文本、Win32 原生弹窗、资源路径与内部标识全在双引号字面量内，必须结合 `scanSexprStrings()` 上下文精确分流：

|来源与上下文|通道 / 归属|提取与防误伤原则|
|---|---|---|
|`.bso` `a3:send-string`（`argIndex === 1`）|点阵通道|必提；符号形态 `clear`/`wait-w`/`wait-e` 无引号自动跳过|
|`.bso` `call-user-func` `2031`/`2133`/`4100`/`4201`/`4302`|点阵通道|必提；涵盖选项（`4302` 仅提非空串）、动态 UI（保留尾随全角空格）与默认存档注释|
|`.bso` `call-user-func 5003`|按寄存器流向分流|核对目标寄存器送入点阵（`2022`/`2133`）还是原生弹窗（`2081`/`7000`）分别归类|
|`*.cfg` `:parts > string`、`:flowmode > spMap > text1`/`text2`|点阵通道|必提；跳过空串、`Version*` 与 `"ダミー"`|
|`*.cfg` `:window-title`、`:product-name`、`:error-message`|Win32 原生通道|必提，**严禁套点阵重映射**；`:author-name` 通常保留原品牌名|
|`.bso` `call-user-func` `2081`/`7000`/`7001`/`7002`（`argIndex === 2`）|Win32 原生通道|必提，**严禁套点阵重映射**；覆盖确认框、提示框、备注输入框与许可窗标题|
|`.bso` `call-user-func` `1008`/`2000`/`2090`/`3003` 与 `7002`（`argIndex === 3`）|排除（资源路径）|一律排除；注意 `7002` 的 `argIndex === 2` 为标题、`3`（如 `"eula.rtf"`）为禁译文件名|
|`*.cfg` `:author-key`、`:product-key`、`:mutex-name`、`:font-*-name` 及路径键|排除（标识 / 字体）|一律排除；警惕 `"ＭＳ 明朝"`、`"ＭＳ ゴシック"` 与 `"ダミー"`|
|不可达开发调试死脚本|排除（死脚本）|核实未被主流程引用后排除（如 `bruns0001`/`0002`/`9021`/`9999` 测试脚本）|

# 导入准备

## 底层原语与自包含打包

容器读写、字节级 S-表达式扫描替换、双边安全码位规划、4bpp BMP 读写与通用 `CP932`/`GBK` 编解码一律复用零外部依赖模块。封包时通过 `ws.skillPath` 拷入 `work/pkg/`，仅使用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/encoding.mjs"), "work/pkg/encoding.mjs");
await copyFile(ws.skillPath("bruns", "scripts/bruns.mjs"), "work/pkg/bruns.mjs");
// 仅当明确启用可选 winmm.dll 代理时再复制：
// await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
```

模块导出分工：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./encoding.mjs`|`decodeCp932`、`encodeCp932`、`decodeGbk`、`encodeGbk`|严格编解码，遇表外字符立即抛错，供 Win32 原生通道与校验复用|
|`./bruns.mjs`<br>容器与脚本|`detectContainer`、`unpackResource`、`packResource`、`scanSexprStrings`、`applyBytePatches`、`verifyResource`、`verifySexprBytes`|保真 `EENZ`/`EENC`/明文封装；跳过 `;` 注释与引号外 `#\x` 原地替换，校验括号引号闭合、字长合规与引号外零污染|
|`./bruns.mjs`<br>点阵与 BMP|`getBitmapCodeTable`、`allocateBitmapCharset`、`getGlyphGridPos`、`parseFontBmp`、`readGlyphPixels`、`writeGlyphPixels`、`buildFontBmp`、`verifyFontBmp`|构建 7,325 格 `CP932 ∩ CP936` 安全表（剔 `0x8140` 与 10 处碰撞）；默认 `redrawNative: true` 全在用字统一重绘；校验非目标格零变动|

## 分包、底稿冻结与依赖固化

- **本体强耦合单包**：将主配置 `*.cfg`、全部含文本 `.bso` 及受影响的 32/64px 成对 `font/ff_*.bmp` 封装进**单个扁平 `.generic` 包**（如 `game.generic`）。
- **严禁共享字体入包**：写回脚本从只读 `ws.fontsDirectory` 接收 `LGBaseFont-Regular.ttf` 路径；随包声明 `@lg/uv` 的 `Pillow` 依赖版本；若启用了可选 `winmm.dll` 代理，将精简 `hooks.c` 固化入包。
- **外置文档拆包**：`eula.rtf`、`*.htm(l)` 与 `COPYING` 独立成包（纯 `.txt` 走内置导入）。

# 原稿与条目

- **双通道显式定位**：私有定位保存相对路径、原始字节区间 `[contentStart, contentEnd]` 与通道标记（`channel: "bitmap" | "native"`），严禁混用通道；保留原文的点阵字将 `CP932` 码位传入 `reservedCodes`。
- **说话人与控制符**：按实际脚本形态配对说话人（同行 `"$N[$A名$K]#R正文"`、跨行紧邻或独立名字脚本），不用脆弱正则误剥 `【体験版】`；保护 `$0`–`$9`/`$A`–`$K`、`$N`、`#R` 与双关注音 `&RA...&RS...&RT`，剥离普通读音假名。
- **原生自动折行与实体文件名**：引擎自带折行与中日禁则，**不要**按固定字数硬插 `#R`；手册/自述中的实体程序或文件名保留原名。

# 翻译后检查

译文写入后，对**全部待写回条目（含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|双通道编码覆盖|点阵通道全部文本经 `allocateBitmapCharset().encode()` 试编；原生通道经 `encodeGbk()` 试编|修正非 BMP 或表外字符，写回遇未映射字符直接抛错|
|单串长度与 2007 奇点|核对每条解码长度 `<= 2970`；2007 旧版额外核对 `!== 1000`|超长收短；2007 版恰好 1000 字时微调标点避开奇点|
|引号与行内控制符|检查译文无半角 `"`、无失配 `$A`–`$K`/`$N`/`#R` 与残留日文注音|半角 `"` 改全角 `“`/`”` 或 `「」`，恢复控制符|
|拼接语序与按钮对齐|复核 `call-user-func 5003` 拼接片段语序（防把 `"No."` 误译为 `"否。"`）与 `2133` 动态按钮尾随全角空格|统一拼接语序并补齐按钮尾随全角空格|
|配套 RTF 与 HTML|检查 `eula.rtf` 头部已改为 `\ansicpg936`/`\deflangfe2052`/`\fcharset134` 及中文字体表；检查 `*.htm(l)` `UTF-8` 声明与实体文件名|修正 RTF 编码头与字体表防弹窗混排；补齐 HTML 声明|

# 写回与验证

## 1. 统一重绘与独立只读门禁

1. **全在用字符统一基线重绘**：汇总全部点阵通道待写回文本（含 `RULE_SKIPPED` 透传项与同行保留前缀），经 `allocateBitmapCharset(usedChars)` 生成全量 `redrawList`，按 [runtime-compat.md](references/runtime-compat.md) 的 4 条绘字铁律经 `Pillow` 使用 `ws.fontsDirectory/LGBaseFont-Regular.ttf` 同步重绘受影响的 32/64px 图集。
2. **独立重建与只读门禁**：脱离 `work/` 仅凭 `.generic` 底稿与 `LGBaseFont-Regular.ttf` 独立生成成品后，直接读取落盘产物校验：
   - `verifyFontBmp(outBuf, origBuf, { expectedCells })` 断言封装一致、目标格非全黑且非目标格零变动（未改图集传 `expectedCells: []` 或调 `verifyResource(..., { expectUnchanged: true })`）；
   - `verifySexprBytes(outBuf, origBuf, { bitmapCodec, isNativeString, legacy2007 })` 断言封装一致、括号引号闭合、字长合规与引号外零污染；
   - **落盘逆向拼句验图**：从最终落盘 `EENZ` 字库解出 `ff_00..02.bmp`，按落盘脚本字节拼出含原生共用字与简体字的完整对白句，经 `ws.emitImage()` 确认同句字号、字重、基线与标点统一。

## 2. 运行时兼容门禁与独立副本实机核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，落实点阵重绘 4 条铁律（严禁 2009+ 裸切 `:font-0-type 0`）。

在独立游戏副本目录免转区启动（清档仅删 `save/bruns-system.dat`，**严禁删除 `save/bruns-system0.dat`**），核对：① 标题栏与 `7002` RTF 弹窗；② 标题菜单与系统弹窗（`2081`/`7000`/`7001`）；③ 正文对白、说话人与实时描边（无字缝粘连、无描边裁切、无字体割裂）。实机修复须经 `files.replaces` 回包固化后再独立重建。

# 交付说明

每次交付都明确说明安装方式与配套关系：

- 交付产物扁平放在译文根目录；备份原目录后按相对路径覆盖 `*.cfg`、`scene/*.bso`、`font/ff_*.bmp`（及随附文档），保留 `libscr.dll`、`umut.dll`、`args.txt`、`save/bruns-system0.dat` 及媒体目录。
- 明确强调 **配置、脚本与 `font/ff_*.bmp` 共用点阵映射，必须成套覆盖**。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|采用默认零 DLL 方案（原生标题/弹窗写简体中文 `GBK`）|在简体中文 Windows（`ACP = 936`）直接双击原主程序免转区运行（中文目录安全）；勿挂 LE/LR 转区以免原生标题与弹窗乱码|
|按需附带了可选 32 位 `winmm.dll` 代理|明确落盘位置：独立 EXE 或根目录 DLL 放游戏根目录；`launch.exe` + `binary/` 结构必须放入 `binary/` 与 `libscr.dll` 同级|
|存在 `7002` 许可弹窗（`eula.rtf`）|弹窗按钮文案位于可执行模块原生对话框资源中，默认保持原样|
|存在 `7001` 存档备注输入框|查看译文与默认备注正常，但手动键入非映射简体字无法被原点阵字库显示|
|存在未处理的贴图文字、音视频、死脚本或保留原件的 `COPYING`|说明保持原文范围及译本文档位置|
|受环境限制未完成全部界面实机核验|如实区分已实机核验与仅静态/离线拼图范围|
