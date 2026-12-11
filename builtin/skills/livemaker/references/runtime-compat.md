本文提供 LiveMaker 跨代码页运行时兼容设计、32 位 `winmm.dll` 代理规范与实机排障方法，配合主技能 `SKILL.md`「写回与验证」执行。

# 4 层独立故障面

LiveMaker 是 32 位老式 Delphi ANSI/MBCS 引擎。跨代码页运行（原生中文 `ACP = 936` 或启用「使用 Unicode UTF-8 提供全球语言支持」`ACP = 65001`）存在 **4 层彼此独立** 的故障面，解决一层不会自动解决其余三层：

|故障层|典型根因|常见表现|
|---|---|---|
|1. 内部 `CP932` 路径与脚本解析|引擎调用 `CharUpperBuffA`、`CompareStringA`、`IsDBCSLeadByte` 处理归档内日文路径与 `.lpm`；在 `ACP = 65001` 下 `CP932` 字节被破坏|启动报 `スタートページがありません`、主菜单 `.lpm` 零按钮、片头后无响应|
|2. 外部磁盘自身路径|切为 `ja-JP` 清单后按 `CP932` 打开自身路径；部分 LiveMaker 3.x 构建即使未挂清单也在内部硬编码 `MultiByteToWideChar(932)` 调 `GetFileAttributesW`/`FindFirstFileW`|游戏放在含非 `CP932` 简体字（如「译」）的目录时打不开自身或找不到文件|
|3. 字体枚举与 GDI 字符集|引擎先调 `EnumFontsA` 按 `CP932` 字节查找 4 个日文标准字体（如 `ＭＳ ゴシック`/`ＭＳ 明朝`），中文 Windows（甚至挂 `ja-JP` 清单）常匹配失败并静默抛 Delphi 异常 `0x0EEDFADE`（`標準フォントがインストールされていません`）或回退全零 `LOGFONT`；另常在 PE/`live.lpb`/`.lsb` 硬编码 `SHIFTJIS_CHARSET (0x80)` 或代码页 `932`|启动停在背景图、零菜单按钮（连原版也复现）；或正文满屏豆腐块 `□`、半角片假名乱码|
|4. ANSI 拆字与原生窗口/标题|部分 LiveMaker 3.x 经硬编码 `MultiByteToWideChar(932)` 直调 `SetWindowTextW`/`MessageBoxW`；另右键菜单、状态栏走 ANSI 遍历，在 `CP932`/`UTF-8` 下目标编码双字节被错拆|正文正常，但窗口标题乱码，或右键系统菜单与状态栏变 `????????` 或错字|

# 静态初筛与路线决策

写回前检查主程序 PE（导入表、是否硬编码 `932`/`SHIFTJIS_CHARSET`）及 `live.lpb`/`.lsb` 是否含 `CP932` 日文字体名，按表决定兼容方案：

|场景|路线|说明|
|---|---|---|
|跨代码页翻译（如 `CP932 → CP936`，默认场景）|路线一：32 位 `winmm.dll` 代理补丁|跨构建通用、不改 EXE 机器码，一次覆盖全部 4 层故障面；仅当静态初筛无日文字体/代码页硬编码且实机四处界面全部正常时可省略|
|仅在 Windows 11 辅助兜底层 1 内部路径|路线二：`activeCodePage=ja-JP` 清单|不可单独作为跨代码页交付方案：无法解决中文 Windows 的 `EnumFontsA` 缺字及层 3/4，且目录须为纯 ASCII/`CP932`|
|针对单构建修改 PE 机器码跳板|不推荐|跨构建脆弱、易随版本失效，不作为首选方案|

# 路线一：32 位 `winmm.dll` 代理补丁

## 全量导出转发与编译

- **必须全量转发系统导出**：同进程内的 `live.dll`（常额外导入 `timeBeginPeriod`/`timeEndPeriod`/`timeKillEvent`/`timeSetEvent`）以及显卡驱动、解码器等第三方 32 位 DLL（如调用 `timeGetDevCaps`）都会从同目录代理 `winmm.dll` 解析入口。**严禁按主程序 EXE 导入表裁剪导出清单**，否则直接弹出「无法定位程序输入点」崩溃。
- **实现方式**：自动解析本机 32 位 `C:\Windows\SysWOW64\winmm.dll` 完整 PE 导出表（全部 193 项：192 个按名导出 + 序号 `#2 NONAME`），通过 `GetSystemDirectoryA` + `LoadLibraryA` 与 x86 naked 跳转跳板（`jmp *g_real_procs[i]`）全量透传，并使用 `.def` 文件声明导出。
- **零环境污染编译命令**（`zig cc` 不支持 `-Wl,--kill-at`）：
  `uv run --with ziglang python -m ziglang cc -target x86-windows-gnu -shared -O2 -s winmm.c winmm.def -o winmm.dll -lgdi32 -luser32 -lkernel32`

## Delphi PE IAT 挂钩

- **按地址扫描 `FirstThunk`**：Delphi 编译的 LiveMaker 主程序导入表常有 `OriginalFirstThunk == 0`（无按名导入表 INT）。须先用 `GetProcAddress` 取得目标系统 API 真实地址，再扫描 `FirstThunk`（IAT）按地址匹配替换。
- **遍历全部重复 DLL 描述符**：Delphi PE 导入表中同一系统 DLL（如 `kernel32.dll`、`user32.dll`）常重复出现多个描述符，同一 API 对应多个 IAT 槽位。挂钩循环**命中首个槽位后不得 `break`**，必须扫完整张导入表替换全部匹配槽位。
- **动态加载的 `live.dll`**：主程序静态导入表常不含 `live.dll`（运行时经 `LoadLibraryA` 加载），`DllMain` 中 `GetModuleHandleA("live.dll")` 通常返回 `NULL`；若需挂钩 `live.dll` 内部 API，须拦截 `LoadLibraryA`/`LoadLibraryExA` 在加载后延迟补挂。

## 字体枚举、渲染与窗口桥接

1. **必挂 `EnumFontsA` 注入标准日文字体别名**：
   - 在代理回调首次收到 `(dwType & TRUETYPE_FONTTYPE) && lplf->lfFaceName[0] != '@'` 时，用局部标记保证**仅注入一次** 4 个 `CP932` 字节族名：`ＭＳ ゴシック`、`ＭＳ Ｐゴシック`、`ＭＳ 明朝`、`ＭＳ Ｐ明朝`，且显式填入 `lfCharSet = SHIFTJIS_CHARSET`、`tmCharSet = SHIFTJIS_CHARSET`、`dwType = TRUETYPE_FONTTYPE`；原回调返回 `0` 时停止继续注入并返回 `0`。
   - 同时拦截 `CreateFontA` / `CreateFontIndirectA`，切换为目标系统通用的纯 ASCII 字体名与对应字符集（如简体中文 `SimHei` + `GB2312_CHARSET` / `0x86`）并转调 `W` 版接口。
2. **GDI 与窗口 `A → W` 桥接**：
   - 拦截 `GetGlyphOutlineA`、`ExtTextOutA`、`DrawTextA`、`GetTextExtentPointA` / `GetTextExtentPoint32A`、`SetWindowTextA`、`SendMessageA`（`WM_SETTEXT`）、`DefWindowProcA`（`WM_SETTEXT`）与 `MessageBoxA`，按目标编码经 `MultiByteToWideChar` 转为 UTF-16LE 后转调对应 `W` 版 API。注意 `GetGlyphOutlineA` 接收 `UINT uChar` 而非字符串：`uChar > 0xFF` 时高字节 `(uChar >> 8) & 0xFF` 为双字节首字节、低字节 `uChar & 0xFF` 为尾字节，须拼 2 字节后再转 `wchar_t` 传给 `GetGlyphOutlineW`。
   - **保护 PE 原生顶部工具栏**：无条件按目标编码解码全部 `DrawTextA`/`ExtTextOutA`，会把原本借 `SHIFTJIS_CHARSET` 正常显示的 PE 内置顶部工具栏（如 `終了`、`画面切替`）破坏成乱码（`廔椆`/`夋柺愗懼`）。可识别这些固定短串直接映射译文，或对其保持 `CP932` 解码。
3. **LiveMaker 3.x `W` 版标题/弹窗还原**：
   - 检查 PE 是否导入 `SetWindowTextW` / `MessageBoxW`。若存在，透传挂钩 `MultiByteToWideChar`，用小型环形缓存记录近期 `CP == 932 || CP == CP_ACP` 的 `(原字节, 输出宽串)`；在 `SetWindowTextW` / `MessageBoxW` 命中缓存宽串时，将对应原字节改按目标编码重新解码为 UTF-16LE。
4. **ANSI 窗口设置标题硬约束**：
   - **禁止将 `CreateWindowExA` 替换为 `CreateWindowExW`**：强行把 Delphi ANSI 窗口改为 Unicode 窗口会破坏消息派发与原生菜单资源。
   - **绕过 `user32` 的 `W → ACP → A` 桥接**：对 ANSI 窗口（`!IsWindowUnicode(hWnd)`）设置或刷新标题（含透传 `CreateWindowExA` 返回后的初始标题刷新），**必须直接调用 `DefWindowProcW(hWnd, WM_SETTEXT, 0, (LPARAM)wbuf)`**，不得调用 `SetWindowTextW` 或 `SendMessageW(WM_SETTEXT)`——否则在 `ACP = 65001` 下 `user32` 先转为 UTF-8 再喂给 ANSI 窗口导致二次乱码，在 `ACP = 932/1252` 下会把目标文字有损变成 `?`。
5. **内部路径大小写与双字节拆字边界**：
   - 拦截 `CharUpperBuffA` / `CharLowerBuffA`，仅转换 ASCII 字母并跳过 DBCS 双字节，在 `ACP = 65001` 下保护内部 `CP932` 路径解析。
   - 优先靠上述 GDI `A → W` 桥接修复右键菜单与状态栏；**慎改全局 `IsDBCSLeadByte` / `CharNextA`**（盲目扩展首字节至 `0x81..0xFE` 在部分 LiveMaker 2 构建中会导致右键菜单每行截断只剩 1 字，或误吞 `CP932` 半角片假名 `0xA1..0xDF`）。确需启用时，必须实机核验右键菜单与路径解析均正常。

# 路线二：`activeCodePage` 清单（辅助选项）

- 外置 `<主程序名>.exe.manifest` 配置 `<activeCodePage>ja-JP</activeCodePage>`（位于 `urn:schemas-microsoft-com:asm.v3` 下的 `http://schemas.microsoft.com/SMI/2019/WindowsSettings`）**仅在 Windows 11 生效**。
- 启用前检查主程序是否已有内嵌 `RT_MANIFEST` 资源（内嵌清单优先于外置清单）；新增或修改外置清单后须刷新主程序修改时间以清除系统 SxS 缓存。
- 须置于纯 ASCII 或纯 `CP932` 路径下，且仍需配合路线一解决 `EnumFontsA`、字体字符集与窗口渲染问题。

# 实机排障协议

1. **原版同环境对照优先**：遇到启动报错、片头卡死或标题页「无菜单」时，先将**未修改原版**置于纯 ASCII 路径下同环境运行，并核查标题脚本是否存在 `<PG>` 等待点击推进，立刻区分写回缺陷与系统环境/字体故障。
2. **后台窗口取证**：自动化截取游戏画面须使用 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)`，不用 `BitBlt`（容易抓到前景遮挡窗口）。
3. **静默无菜单/卡死定位**：若进程存活、无弹窗却停在背景图，可在探针版 `winmm.dll` 中挂钩 `SetFilePointer` 追踪归档读取位置，并注册 `AddVectoredExceptionHandler` 捕获被事件循环吞掉的 Delphi 异常 `0x0EEDFADE`，核对异常信息是否指向缺字（`標準フォントがインストールされていません`）或缺失脚本。
4. **避免在桌面无预检拉起实验性代理**：拉起带实验性 `winmm.dll` 的主程序前，先完成全量 193 导出表自检，避免系统级「无法定位程序输入点」错误弹窗阻塞用户桌面。
