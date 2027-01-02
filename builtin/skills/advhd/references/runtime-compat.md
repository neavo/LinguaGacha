本文提供 AdvHD（`WillPlus` / `ADV Player HD`）跨代五大底层故障面、32 位 `winmm.dll` 挂钩规格（由 `buildAdvhdHooksC()` 一键生成）、DPI 感知实机抓图协议与排障速查清单。跨代码页通则、`lg_proxy_core.h` 公共原语、编译命令与隔离目录安全红线见 `generic-package` 的 `references/win32-compat.md`。

# 一、AdvHD 五大底层故障面与对策

经初代 `.WSC`（`1.0`）至现代 `AdvHD.exe`（`1.5.2`～`1.9.9.15`）全代际实证，全部主程序均为 32 位 Win32 PE 并静态导入 `WINMM.dll`，存在五类核心故障面：

|故障面|实证机制与风险|本技能对策|
|---|---|---|
|**初代 `.WSC` 区域硬锁、`LoadStringA` 双重乱码与 ANSI 启动框乱码**|初代主程序启动时硬检 `PRIMARYLANGID(GetSystemDefaultLCID()) == 0x11`（日语 `0x0411`），在简中系统点启动框 `OK` 即弹错误框退出；`LoadStringA` 吐出 GBK 导致默认字体名 `ＭＳ ゴシック` 失配且报错串双重乱码；启动框 `DialogBoxParamA` + `CB_ADDSTRING` 在简中系统下必出 GBK 乱码且静态标签截断；存档建夹走 `CreateDirectoryA`|开启 `isLegacyWsc: true`：仅对主模块 IAT 挂载 `LCID`/`LangID`=`0x0411`、`ACP`/`OEMCP`=`932`、`LoadStringA` 宽串安全截断桥接（零污染系统 DLL）；同步启用 `CreateDirectoryA` 路径桥接、`SendDlgItemMessageA`/`SendMessageA` 列表消息转 `W` 版及 `uiTranslations` 对话框树汉化|
|**`1.5.x` `CP_THREAD_ACP` 乱码陷阱**|`AdvHD 1.5.x` 调用 `MultiByteToWideChar` 时未显式传 `932`，而是传入 `CP_THREAD_ACP(3)` 或 `CP_ACP(0)`，在简中 Windows（`ACP = 936`）下将 `.ws2` 与 Lua `5.1` 字节按 GBK 错译为乱码|挂钩 `MultiByteToWideChar` / `WideCharToMultiByte`，同时对 `932`、`CP_ACP(0)`、`CP_THREAD_ACP(3)` 统一走 SJIS 隧道解码|
|**`1.9+` 双代码页共存与 `65001` 红线**|`AdvHD 1.9+` 同进程内 `.ws2` 仍走 `CP932`，而 Lua `5.3`（`GameInfo.lua`、`LegacyGame_utf8.lua`）直接传 `CP_UTF8(65001)`；若误拦截 `65001` 会导致标题、样句、存档日期与回想名彻底花屏|仅放行 `932`/`0`/`3` 走隧道，**`CP_UTF8(65001)` 及其他代码页 100% 原样透传原系统 API**|
|**PE `.rsrc` 内嵌 `10/SCRIPT` 抢占外置包**|部分版本（如 `1.7.x`）将 `Script.arc` 嵌入主程序 `RT_RCDATA(10)` 的 `"SCRIPT"` 节点，引擎优先读取内嵌资源，直接投放外置 `Script.arc` 会被静默遮蔽|挂钩 `FindResourceW`，当主程序同级存在 `<lpName>.arc` 时置 `ERROR_RESOURCE_NAME_NOT_FOUND` 返回 `NULL`，**0 字节改 EXE** 触发外置加载|
|**`.PTF` 内嵌字体、`lfWidth` 压扁与 `1.9+` `Tahoma` 漏映射**|引擎常向 `CreateFontIndirectA/W` 传半角 `lfWidth`、请求 `MS UI Gothic` 或 `Fonts.arc` 内嵌日文字体（缺简中字），且 `1.9+` 存档时间戳/备注与回想列表硬编码 `Tahoma`|拦截空名、日文默认族名、`Noto/Source Han` 与 `Tahoma`，统一改用私有校准 `LGBaseFontAH` 并**强制 `lfWidth = 0`、`lfCharSet = DEFAULT_CHARSET`**|

# 二、`buildAdvhdHooksC()` 选项与挂钩规格

正式代理 `hooks.c` 一律由 `advhd.mjs` 的 `buildAdvhdHooksC(options)` 生成（已自带 `#include "lg_tunnel_table.h"` 与 `#include "lg_proxy_core.h"`），配合 `buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: true })` 与 `tunnel.exportTunnelCHeader()` 编译。

## 选项契约

|选项|默认值|用途|
|---|---|---|
|`fontFile`|`"LGBaseFont-AH.ttf"`|主程序同级私有校准字体文件名|
|`fontFamily`|`"LGBaseFontAH"`|校准字体独立族名（须与 `calibrateTtfFont` 一致）|
|`windowTitle`|`""`|译后主窗中文标题（仅初代 `legacy-wsc` 传入；现代版由 `GameInfo.lua` 原生承载）|
|`isLegacyWsc`|`false`|初代 `.WSC` 开关；为 `true` 时自动默认开启 `enableLegacyRuntimeFixes` 与 `enablePathBridge`|
|`enableExternalArcOverride`|`true`|启用 `FindResourceW(RT_RCDATA)` 外置 `<Name>.arc` 覆盖|
|`enableLegacyRuntimeFixes`|跟随 `isLegacyWsc`|仅对主模块 IAT 挂载 `LCID`/`LangID`=`0x0411`、`ACP`/`OEMCP`=`932`、`LoadStringA` 宽串隧道桥接|
|`enablePathBridge`|跟随 `isLegacyWsc`|开启 `CreateFileA`/`GetFileAttributesA`/`CreateDirectoryA` 非 ASCII 路径桥接|
|`uiTranslations`|`null`|可选 `{ exact: [{ src, dst }], fragments: [{ src, dst }] }`；非空时生成静态宽字符映射表并挂钩 `DialogBoxParamA/W` 与弹窗文本映射|

## 内置挂钩清单

|系统库|挂钩 API|AdvHD 专属行为与不变量|
|---|---|---|
|`kernel32.dll`|`MultiByteToWideChar`<br>`WideCharToMultiByte`|仅拦截 `932`/`CP_ACP`/`CP_THREAD_ACP`（`CP_UTF8` 100% 透传）；严格支持 `cchWideChar == 0` / `cbMultiByte == 0` 长度探测与 `cbMultiByte < 0` vs `> 0` 契约，维护 `lpUsedDefaultChar`|
|`kernel32.dll`|`FindResourceW`|主模块查询 `RT_RCDATA(10)` 命名资源且同目录存在 `<Name>.arc` 时返回 `NULL`，令引擎加载外置 `Script.arc`|
|`kernel32.dll`<br>（主模块 IAT）|`GetSystemDefaultLCID` / `GetUserDefaultLCID`<br>`GetSystemDefaultLangID` / `GetUserDefaultLangID`<br>`GetACP` / `GetOEMCP`|`enableLegacyRuntimeFixes` 开启时仅修补主模块 IAT（不碰系统 DLL），分别返回 `0x0411` 与 `932`，解除初代日语区域硬锁与静态 CRT 编码表异常|
|`kernel32.dll`<br>（按需路径桥接）|`CreateFileA` / `GetFileAttributesA`<br>`CreateDirectoryA`|`enablePathBridge` 开启时将含非 ASCII 路径经隧道解码转调 `W` 版，修复初代日文作品名存档建夹乱码与中日混排路径读取|
|`gdi32.dll`|`CreateFontIndirectA/W`<br>`EnumFontFamiliesExA/W`<br>`GetGlyphOutlineA` / `TextOutA` / `ExtTextOutA`|首次触发私有加载 `LGBaseFont-AH.ttf`；重映射日文默认族名、`Noto/Source Han` 与 `Tahoma` 并强制 `lfWidth = 0`；ANSI 绘字 API 透传 `*_GLYPH_INDEX` 后其余无损转 `W` 版|
|`user32.dll`|`CreateWindowExA/W` / `SetWindowTextA/W`<br>`DefWindowProcA` / `MessageBoxA`<br>`SendDlgItemMessageA` / `SendMessageA`|主窗锁定经 `GetClassNameW` **排除 `#32770` 对话框**，且旧 `g_main_hwnd` 销毁后（`!IsWindow`）允许重锁真正游戏主窗；`SendDlgItemMessageA`/`SendMessageA` 对 `WM_SETTEXT` 及经 `GetClassNameW` 核验为 `ComboBox`/`ListBox` 的 `CB_*`/`LB_*` 字符串消息经隧道转 `W` 版；`MessageBoxA` 同步应用 `windowTitle` 与可选 `uiTranslations`|
|`user32.dll`<br>（初代/按需）|`LoadStringA`（主模块 IAT）<br>`DialogBoxParamA/W`（`uiTranslations` 非空）|`LoadStringA` 仅转调 `LoadStringW` 经隧道按小缓冲逐字安全截断编码（读取层不改原文，防破坏内部默认字体名）；`DialogBoxParamA/W` 在游戏 `WM_INITDIALOG` 完成后递归翻译对话框标题（ANSI 顶层框走 `DefWindowProcW`）与全部子控件树|

# 三、实机验收抓图协议与排障速查

## 标准实机验收抓图协议

1. **前置**：以正常窗口方式启动独立副本主程序（**严禁 `Minimized`**），抓图辅助进程先调用 `SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)`（或 `SetProcessDPIAware`），防止高分屏只截到左上角半截。
2. **过启动设置框**：等待窗口就绪后按 PID 枚举顶层窗；若出现 `#32770` 启动设置框（`起動設定` / `Settings`），初代先抓一张启动框验收图核对中文与下拉项，再向该对话框发 `WM_COMMAND(IDOK)` 关闭。
3. **重枚举主窗与零报错断言**：等待 1～3 秒后**按 PID 重新枚举顶层可见窗**，丢弃已销毁旧句柄——若仍存在 `#32770` 顶层窗则立即判失败并读出其静态文本定位报错；确认新建的非 `#32770` 主窗客户区宽高有效（非 `1×1` 或 `42×14`）后用 `PrintWindow(..., PW_RENDERFULLCONTENT)` 抓图。

## 高频排障速查表

|现象|常见根因|定位与修复动作|
|---|---|---|
|初代点启动设置 `OK` 后弹 `･｢･ﾗ...` 乱码错误退出|未开启 `isLegacyWsc: true` / `enableLegacyRuntimeFixes`，主程序 `LCID` 硬检失败且 `LoadStringA` 吐出 GBK 双重乱码|确认经 `buildAdvhdHooksC({ isLegacyWsc: true, ... })` 重新编译 `winmm.dll`，并核实主模块 IAT 挂钩生效|
|初代启动框下拉列表出现 `傾僗儁...` 乱码或标签残缺|未将初代 PE `RT_DIALOG`/`.rdata` 启动框文案纳入 `uiTranslations`，或缺少 `SendDlgItemMessageA` 列表消息隧道桥接|使用 `buildAdvhdPackageItems()` 默认提取 `legacy_ui_*` 并经 `writebackAdvhdPackage()` 重建|
|自动化抓图拍出 `1×1` 黑图、`42×14` 最小化条或仅左上角半截|以 `Minimized` 启动、点过 `-Settings` 后沿用已销毁旧 `HWND`，或抓图进程未开启 Per-Monitor DPI Awareness|改正常窗口启动，关闭 `#32770` 后按 PID 重新枚举新主窗句柄，抓图前开启 DPI 感知|
|进游戏对白空白、末尾少 1 字或整段变成单行|自行简化了 `MultiByteToWideChar` 长度探测契约，或 `escaped_n` 条目里的字面量 `\n` 在批译阶段被转成了真换行 `0x0A`|使用 `buildAdvhdHooksC()` 原生实现，译后检查全量运行 `normalizeAdvhdTranslationItem()`|
|剧情仍显示原文、改动看似未生效|`1.9+` 游戏真实剧情在 `Rio1.arc` / `TRio.arc` 而误改了空壳 `Rio.arc`；或内嵌 `10/SCRIPT` 漏开 `enableExternalArcOverride`|以 `inspectAdvhdDir().scenarioArcs` 为准，确认外置 `Script.arc` 与 `winmm.dll` 同级落盘|
|标题、样句、存档日期或回想列表乱码|Lua `5.3` `GameInfo.lua` / `*_utf8.lua` 误走了 `tunnel` 编码（或非 UTF-8 Lua 脚本误走了 `"utf8"`），或 `MultiByteToWideChar` 误拦 `CP_UTF8(65001)`|核查各 Lua 文件严格按 `inspectScriptArc()` 标记的 `encoding`（`"utf8"` vs `"tunnel"`）写回并通过 `verifyLuaStrings()`|
|正文、存档时间或回想字体缺字、发虚或横向压扁|未命中 `Tahoma` 或内嵌日文字体族名重映射，或未清 `lfWidth = 0` / 缺同级 `LGBaseFont-AH.ttf`|检查主程序同级存在 `LGBaseFont-AH.ttf`，并确认使用新版 `buildAdvhdHooksC()`|
|选项跳转错位、点击闪退或文本截断|`.WSC` `wsc_chapter > 120 B` / `wsc_float > 240 B`，或未重定位选项内嵌跳转|重新执行 `verifyWsc()` / `verifyWs2()` 校验全部跳转落点与定长上限后再打包|
