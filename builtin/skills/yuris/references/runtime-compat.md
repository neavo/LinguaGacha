本文提供 YU-RIS 跨代码页运行时兼容设计、SJIS 隧道 + 32 位 `version.dll` 代理规范、无 DLL 降级边界与后台排障协议，配合主技能 `SKILL.md`「写回与验证」执行。

# 4 层独立故障面

YU-RIS（实证范围 `v466`～`v488`）是 32 位 MSVC ANSI 引擎，具备三项底层特征：

- 内部拆双字节完全依赖 `.data` 中的 256 字节 `SJIS_LEAD_TABLE`（`0x81..0x9F`、`0xE0..0xFC`），不调用 `IsDBCSLeadByte`。
- 绘字全程仅经 1 处 `TextOutA` 严格逐字（1–2 字节）绘制到 1-bit DIB，不依赖 GDI 测宽 API（等宽按字节数算宽，比例字体直接扫描 DIB 像素算宽）。
- 主程序无 `GetACP()` 启动强校验。

在中文 Windows（`ACP = 936`）或 UTF-8 Windows（`ACP = 65001`）下存在 **4 层彼此独立** 的故障面：

|故障层|实证根因|典型表现|
|---|---|---|
|1. GDI 绘字解码|`CreateFontIndirectA` 硬编码 `lfCharSet = DEFAULT_CHARSET (1)`，`TextOutA` 传入 1–2 字节 CP932；在 `ACP = 936` 按 GBK 错解，在 `ACP = 65001` 成非法 UTF-8|正文乱码或空白；直接写裸 GBK 会把 `0xA1..0xDF` 首字节汉字拆成半角片假名|
|2. 字体枚举与默认槽位|`EnumFontFamiliesExA` 回调拿 `elfScript` 硬比 CP932 `"日本語"`，并按 CP932 串依次匹配 `ＭＳ ゴシック` 等 5 个名；中文系统全败|设置页无可选字体，8 个字体槽退化为系统默认 `[0]`|
|3. 原生窗口、菜单与弹窗|`CreateWindowExA`、`SetWindowTextA`、`SendMessageA(WM_SETTEXT)`、`MessageBoxA`、`InsertMenuItemA`、`GetWindowTextA` 全走 ANSI 接口|标题栏、系统菜单、退出/确认弹窗与主角名输入框 `IDD_YSI` 乱码|
|4. 非 ASCII 目录与只读检测|启动用 `GetModuleFileNameA` + `SJIS_LEAD_TABLE` 规范路径，并调 `GetTempFileNameA` 检测目录可写性|游戏位于日文或中日混排目录时误报只读介质或打不开封包|

# 静态初筛与路线决策

写回前检查主程序 PE 导入表（确认 32 位 x86 且静态导入 `VERSION.dll`；极少数不导入 `VERSION.dll` 的构建可核查 `WINMM.dll` 备选），按场景选择路线：

|场景|路线|说明|
|---|---|---|
|跨代码页翻译（如 `CP932 → 简体中文`，默认主路线）|路线一：SJIS 隧道 + 32 位 `version.dll` 代理|零改 EXE、零定制 `.ttf`、免装字体、免转区、零脚本字体名改动，一次覆盖全部 4 层故障面；直接双击原 `.exe` 运行|
|仅修改 `<activeCodePage>` 清单|不可单独使用|主程序普遍已有内嵌 `RT_MANIFEST`（优先于外置清单），`ja-JP` 清单仅 Windows 11 生效，且实测无法修正 GDI 默认绘字与 `EnumFontFamiliesExA` 匹配，仍会乱码|
|用户明确要求不放任何 DLL 补丁|降级方案：无 DLL 定制字体|见文末「降级方案」，仅覆盖部分场景且须明示局限|

# 路线一：SJIS 隧道与 32 位 `version.dll` 代理

## 1. 全量 17 导出转发与编译

- **全量转发**：32 位系统 `SysWOW64\version.dll` 仅有 **17 个导出**（`GetFileVersionInfoA`、`GetFileVersionInfoByHandle`、`GetFileVersionInfoExA/W`、`GetFileVersionInfoSizeA/W`、`GetFileVersionInfoSizeExA/W`、`GetFileVersionInfoW`、`VerFindFileA/W`、`VerInstallFileA/W`、`VerLanguageNameA/W`、`VerQueryValueA/W`）。在 `DllMain(DLL_PROCESS_ATTACH)` 中经 `GetSystemDirectoryA` + `LoadLibraryA` 加载系统原版 `version.dll`，用 x86 `naked` 跳板与 `.def` 文件按序全量转发。
- **静态表直编入 DLL**：由 `scripts/yuris.mjs` 的 `exportTunnelCHeader()` 生成静态隧道表头并直接 `#include` 编进 `version.dll`，交付目录无需额外散落映射文件。
- **零环境污染编译命令**：
  `uv run --with ziglang python -m ziglang cc -target x86-windows-gnu -shared -O2 -s version.c version.def -o version.dll -lgdi32 -luser32 -lkernel32`

## 2. 隧道码位分区与编解码规则

脚本与代理 DLL 共享同一套 SJIS 双字节边界规则（首字节 `0x81..0x9F` 或 `0xE0..0xFC`，尾字节避开 `0x5C`、`0x7F`，并避开 `0x81..0x84` 符号区——引擎内部对 `0x81 0x92` 存在特判，且 `0x81 0x40` 为全角空格），从而 **0 字节修改 EXE** 即可安全穿过引擎内部 `SJIS_LEAD_TABLE` 与控制符解析：

- **静态区（`yuris.mjs` 分配）**：优先使用 PUA（`0xF0..0xF7`）与 CP932 未定义区（`0xEB..0xEC`、`0xEF`、`0xFC4C..0xFCFC`），表外字符映射为唯一 `wchar_t`；原生 CP932 字符直出不占槽。
- **动态区（`version.dll` 独占）**：预留 `0xF8..0xF9`（374 槽，互斥锁保护），运行时专供 `GetWindowTextA`（玩家自由输入主角名）与 `GetModuleFileNameA`/`FindFirstFileA` 返回的非 ASCII 路径字符动态分配与回显。
- **统一解码 `decode_yuris_to_wide`**：按 `SJIS_LEAD_TABLE` 逐字遍历——命中 `g_tunnel[b0][b1]` 直接输出映射 `wchar_t`，未命中按 `MultiByteToWideChar(932, ...)` 转 UTF-16LE，完全与系统 `ACP` 解耦。

## 3. PE IAT 挂钩与 5 项实机必防暗雷

扫描主程序 EXE 全部导入描述符（不因首个匹配提前 `break`，同时兼容按名 INT 与按地址 `FirstThunk` 匹配），挂载以下 4 组 API，并严格落实实机验证出的 5 项防御点：

### 1. GDI 绘字与字体枚举（`GDI32.dll`）

- **`TextOutA`**：经 `decode_yuris_to_wide` 转为 UTF-16LE 后转调 `TextOutW`（1-bit DIB 测宽与 4× 抗锯齿自动生效）。
- **`CreateFontIndirectA`**：复制 `LOGFONTA` 至 `LOGFONTW`，设为 `GB2312_CHARSET`，将空字体名及含 `ゴシック`/`Gothic` 的族名映射为 `SimHei`、含 `明朝`/`Mincho` 的映射为 `SimSun`（其余中文字体名透传），转调 `CreateFontIndirectW`。
- **`EnumFontFamiliesExA`**：引擎按 `lfPitchAndFamily & 3 == 1`（`FIXED_PITCH`）分流等宽计算与 DIB 比例测宽，且默认槽位依次匹配 `ＭＳ ゴシック`、`標準ゴシック`、`ＭＳ Ｐゴシック`、`ＭＳ 明朝`、`標準明朝`。须在代理回调中做到：
  - 首次遇到非 `@` 竖排 TrueType 字体时，用局部标记**仅注入一次** 4 个 CP932 族名（`ＭＳ ゴシック`、`ＭＳ Ｐゴシック`、`ＭＳ 明朝`、`ＭＳ Ｐ明朝`），`elfScript` 填 CP932 `"日本語"`、`lfCharSet = SHIFTJIS_CHARSET`；
  - 4 个族名分别填入 `FIXED_PITCH | FF_MODERN`、`VARIABLE_PITCH | FF_MODERN`、`FIXED_PITCH | FF_ROMAN`、`VARIABLE_PITCH | FF_ROMAN`；
  - 同时将枚举到的 `GB2312_CHARSET` 非 `@` 字体 `elfScript` 也标为 CP932 `"日本語"`，让玩家可在设置页自由切换中文字体。

### 2. 标题栏二次覆写防护（`USER32.dll`）

- YU-RIS 在 `CreateWindowExA` 之后还会经 `SendMessageA(hwnd, WM_SETTEXT, ...)` 覆写标题。
- **禁止**将 `CreateWindowExA` 改为 `CreateWindowExW`。
- 须同时拦截 `CreateWindowExA`（创建返回后补刷）、`SetWindowTextA`、`SendMessageA(WM_SETTEXT)` 与 `DefWindowProcA(WM_SETTEXT)`，对 ANSI 窗口统一直接调用 `DefWindowProcW(hwnd, WM_SETTEXT, 0, (LPARAM)wbuf)`，绕过 `user32` 的 `W → ACP → A` 有损转码。

### 3. `InsertMenuItemA` 结构体与分隔符防护（`USER32.dll`）

- 老版 MSVC 传入的 `MENUITEMINFOA` 可能仅为 44 字节，且 `MFT_SEPARATOR` 因 `MFT_STRING == 0` 易被误当字符串解引用导致部分新版（如 `v488`）启动卡死在隐藏窗。
- 必须守卫 `lpmii && lpmii->cbSize >= 44`；仅在满足以下全部条件时才转为 `MENUITEMINFOW` 调 `InsertMenuItemW`（仅 `cbSize >= sizeof(MENUITEMINFOA)` 时复制 `hbmpItem`），其余一律透传原函数：
  - `(fMask & MIIM_STRING)` 或 `(fMask & MIIM_TYPE) && !(fType & (MFT_BITMAP | MFT_SEPARATOR | MFT_OWNERDRAW))`；
  - `dwTypeData && !IS_INTRESOURCE(dwTypeData)`。

### 4. 弹窗与输入框（`USER32.dll`）

- **`MessageBoxA`**：经 `decode_yuris_to_wide` 转调 `MessageBoxW`。
- **`GetWindowTextA`**：调 `GetWindowTextW` 后经 `encode_wide_to_yuris` 回填，兜底 `IDD_YSI` 主角名输入。
- **`encode_wide_to_yuris` 防碰撞规则**：先尝试 `WideCharToMultiByte(932, WC_NO_BEST_FIT_CHARS, ...)`，仅当无默认替换且生成的双字节**不与 `g_tunnel` 已有槽位碰撞**时直出，否则复用已有隧道槽位或从 `0xF8..0xF9` 动态分配。

### 5. 非 ASCII 路径与只读检测防护（`KERNEL32.dll`）

- **`GetModuleFileNameA`**：先调 `GetModuleFileNameW`，路径含非 ASCII 字符时经 `encode_wide_to_yuris` 编入隧道安全通过 `SJIS_LEAD_TABLE`。
- **全量桥接文件与目录 API（含启动可写性检测依赖的 `GetTempFileNameA`）**：
  - 覆盖列表：`CreateFileA`、`FindFirstFileA`（结果文件名经 `encode_wide_to_yuris` 回写）、`CreateDirectoryA`、`RemoveDirectoryA`、`DeleteFileA`、`GetFileAttributesA`、`SetCurrentDirectoryA`、`MoveFileA`、`CopyFileA`、`GetTempFileNameA`、`GetFullPathNameA`（`lpFilePart` 按回填后的隧道字符串找末个 `\`）。
  - 仅在路径含非 ASCII 字节时先试 `W` 版，失败或纯 ASCII 回落原函数。
- 若游戏外部视频或 Flash 媒体文件名含日文并在非日区打不开，再按需检查引擎内的 `MultiByteToWideChar(CP_ACP)` 调用点。

## 4. 已验证范围与交付清理

- **已实机验证范围**：覆盖 `v466`～`v488`（含独立脚本包与合并单大包、`update1.ypf` 增量覆盖、日文及中日混排目录与非 ASCII 主程序名、`IDD_YSI` 主角名输入框），在简体中文 Windows（`ACP = 936`）及进程级 `UTF-8` 清单下四处界面均通过实机验证。
- **未实测边界**：未在将整机系统全局代码页切为 `65001` 重启、原生非中文/日文 Windows，或 `v466` 以下旧版引擎上执行实机验证；交付说明须如实界定范围。
- **交付清理**：正式交付版 `version.dll` 须关闭文件调试日志（避免在游戏目录生成残留 `.log`）并移除测试用输入钩子。

# 降级方案：无 DLL 定制字体

仅当用户明确要求「不附带任何代理 DLL」时采用此降级路线，并须在「交付说明」中明示其局限：

- **编码与全量字体覆盖**：保持脚本为合法 SJIS 双字节（借位替身字节必须避开尾字节 `0x5C`、`0x7F` 及外字区 `> 0xEA`），按目标系统 `ACP`（如 `936`）或日语转区（`932`）构建反向 `cmap` 定制子集字体；同时**必须**按 `ysc.ybn` 扫描并替换全部 `FONT`/`FONT.NAME` 指令（不能只替换字面量 `ＭＳ ゴシック`，否则动态字体按钮会显示借位生僻字）。
- **字体度量与 JIS 代码页位**：生成定制字体时须同步设置 ASCII 为半宽、双字节字符为全宽、平均字宽为半个 `em`、标记等宽属性（防绘字挤压重叠），并在 `OS/2.ulCodePageRange1` 中置位 JIS 代码页位（`1 << 17`），避免 GDI 在 `SHIFTJIS_CHARSET` 下拒绝匹配该字体。
- **临时加载约束**：若配合外部启动器临时加载字体，必须允许系统枚举（不得使用 `FR_NOT_ENUM`），否则 YU-RIS 无法匹配字体。
- **固有局限**：绑定单一系统代码页（`ACP = 936` 错解方案在 `UTF-8 Beta 65001` 或其他语系系统下会乱码）；字体子集化后玩家在设置页切字体或自由输入主角名（`IDD_YSI`）会失效；且不解决原生标题栏、系统菜单、`MessageBoxA` 与非 ASCII 目录只读检测。

# 实机排障与后台核验协议

1. **原版对照优先**：出现启动报错、黑屏或卡死时，先将未修改原版置于纯 ASCII 路径做同环境对照，再排查 `update1.ypf` 与 `version.dll`。
2. **后台无打扰截屏（不抢焦点与鼠标）**：
   - Direct3D 9 在隐藏的 `CreateDesktop` 桌面上会报 `[Direct3Dエラー]`，不要用隐藏桌面启动常规完整游戏（仅做无交互绘图实验时，临时副本 `yscfg.dat` 偏移 32 写入小端 `3` 可切换图形模式）。
   - 在默认桌面以无激活状态启动并将窗口置于底序（`SW_SHOWNOACTIVATE` + `HWND_BOTTOM`），使用 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 截屏，不用 `BitBlt`（避免抓到前景窗口）。
   - 去除游戏副本上的 `Zone.Identifier` 标记，防止系统安全警告弹窗阻塞。
3. **卡死定位**：若加挂 `version.dll` 后进程卡在隐藏窗口不显示主界面，优先二分检查 `InsertMenuItemA` 结构体守卫与文件 API 的非 ASCII 判定；正式版打包前务必移除调试探针。
