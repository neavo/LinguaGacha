本文提供 RealLive（实证范围 `v1.3.9.5`～`v1.6.5.9`）的跨代码页五层故障面、32 位 `winmm.dll` 系统代理规范、字体度量校准与旧档排雷、可选原生对话框处理、隔离副本实机验收协议与无 DLL 降级边界，配合主技能 [SKILL.md](../SKILL.md)「写回与验证」执行。

# 五层独立故障面

经 2006～2013 五款跨代 RealLive 二进制导入表分析与中文 Windows 实机实证，RealLive 为 32 位 MSVC ANSI 引擎，全部版本均静态导入 `WINMM.dll`、走 GDI（`CreateFontA`/`GetGlyphOutlineA`/`TextOutA`/`EnumFontFamiliesA`）绘字与 Win32 ANSI (`A`) 界面 API。在简体中文 Windows（`ACP = 936`）或 UTF-8 Windows（`ACP = 65001`）下存在 **5 层独立故障面**：

|故障层|实证根因|典型表现|
|---|---|---|
|**1. 四重日区/时区/系统语言锁**|`v1.5+`/`v1.6+` 依次校验 `GetACP`/`GetThreadLocale`/`GetLocaleInfoA`、`GetTimeZoneInformation`（不仅查 `Bias == -540`，还查 `StandardName` 含日文「東京」）以及 `VerQueryValueA("\\VarFileInfo\\Translation")`（读系统 DLL 版本语言校验 `0x0411`）|静默退出码 `0`、弹 `"This Game is Japan Only"` 或 `日本語版Windows判定`；便携 Locale Emulator 在中文 Windows 下返回 `"东京标准时间"`→CP932 `?京?准??`，同样被拒|
|**2. 进程内编码分裂**|仅靠 Win11 `<activeCodePage>ja-JP</activeCodePage>` 清单无法绕过时区与 `VerQueryValueA`，且主窗标题、`Start.ini` 与字节码动态副标题 `#\x01\x04\x00\x00` 仍被窗口管理器按系统 `ACP = 936` 解读；向 `Gameexe.ini` 直写 GBK 则破坏 SJIS 引号扫描报错|正文正常但窗口主/副标题乱码；`Gameexe.ini` 启动弹窗报「半角コードの途中で改行」|
|**3. 私有字体过滤与 `REALLIVE.sav` 劫持**|`AddFontResourceExW(..., FR_PRIVATE, 0)` 加载的私有中文字体会被 `EnumFontFamiliesA(SHIFTJIS_CHARSET)` 过滤；且游戏会把旧字体名（如 `ＭＳ ゴシック`）持久化写入 `SAVEDATA/REALLIVE.sav`（或 `#REGNAME` 注册表）|「字体设置」列表为空；或游戏无视默认字体直接用 `ＭＳ ゴシック` 将隧道码位渲染成生僻字|
|**4. 高 Ascent 字体「剃头」与盲缩「发虚」**|`LGBaseFont-Regular.ttf` 原始 `usWinAscent/usWinDescent`（`2376/655` @ `upm=2048`）比日文 `ＭＳ ゴシック` 高近 50%，直接喂给 `GetGlyphOutlineA` 会顶出日文字格；若在 Hook 内盲目缩放字号则会破坏像素对齐|选项与对白汉字上沿被切平（剃头），或笔画糊边发虚|
|**5. UAC 阻塞与单实例静默退出**|外置 `RealLive.exe.manifest` / `Start.exe.manifest` 默认声明 `requireAdministrator`；主窗类 `VisualArts_System2000_RealLive` 单实例互斥|普通权限或测试脚本无法拉起；系统残留旧实例时新进程直接以退出码 `0` 结束|

# 路线决策

写回前检查 `RealLive.exe` 的 PE 导入表（确认 32 位 x86 且静态导入 `WINMM.dll`）：

|场景|路线|说明|
|---|---|---|
|跨代码页翻译（如 `CP932 → 简体中文`，默认主路线）|**SJIS 隧道 + 32 位 `winmm.dll` 代理 + 校准私有 `LGBaseFont`**|0 字节改 `RealLive.exe`、免装字体、免转区、免外部启动器，一次覆盖全部 5 层故障面；直接双击原 `.exe` 运行|
|仅改 `<activeCodePage>` 清单或捆绑便携 Locale Emulator|**禁止作为默认方案**|清单无法通过 `v1.6+` 时区/`VerQueryValueA` 且存在标题编码分裂；便携 LE 在中文 Windows 下触发 `?京?准??` 时区拦截且附带外部依赖与托管程序集风险|
|用户明确要求不放任何 DLL 补丁|降级方案：无 DLL 路线|见文末「无 DLL 降级边界」，须在交付说明中如实披露局限|

# 默认主路线：32 位 `winmm.dll` 代理与校准字体

## 1. 全量导出转发与零污染编译

- **全量转发**：解析本机 32 位 `C:\Windows\SysWOW64\winmm.dll` 完整导出表（含 `NONAME` 序号导出），在 `DllMain(DLL_PROCESS_ATTACH)` 中经 `GetSystemDirectoryA` + `LoadLibraryA` 加载真系统库，用 x86 `naked` 跳板与 `.def` 全量转发，确保 BGM/音效/计时器零异常。
- **静态隧道表直编入 DLL**：由 `reallive.mjs` 的 `tunnel.exportTunnelCHeader()` 生成 `rl_tunnel.h` 并直接 `#include` 编进 `winmm.dll`，交付目录不散落额外映射表文件。
- **构建命令**：
  ```
  uv run --with ziglang python -m ziglang cc -target x86-windows-gnu -shared -O2 -s winmm.c winmm.def -o winmm.dll -lgdi32 -luser32 -lkernel32 -lversion
  ```
  `winmm.c` 与 `winmm.def` 源码随核心 `.generic` 包固化，交付前移除任何调试日志或测试钩子。

## 2. 隧道解码与动态输入分区

脚本、`Gameexe.ini` 与 `winmm.dll` 共享同一套 SJIS 双字节步进规则（首字节 `0x81..0x9F` 或 `0xE0..0xFC`）：

- **静态区（`reallive.mjs` 分配）**：优先 `0xF0..0xF7` EUDC 私有区（1,488 槽，与标准 CP932 日文 0 碰撞），启动时由 `g_static_tunnel[]` 一次性填入 64K 查找表 `g_tunnel[256][256]`。
- **动态区（`winmm.dll` 独占）**：预留 `0xF8..0xF9`（372 槽，临界区保护），运行时专供 `GetWindowTextA` / `GetDlgItemTextA`（玩家自由输入主角名 `％Ａ`/`％Ｂ`）动态编码与回显。
- **统一解码 `decode_rl_to_wide`**：按 SJIS 双字节步进——命中 `g_tunnel[b0][b1]` 输出映射 `wchar_t`，未命中按 `MultiByteToWideChar(932, ...)` 转 UTF-16LE，完全与系统 `ACP` 解耦；单字符 `decode_rl_char(UINT ch)` 共用同一查找表（供 `GetGlyphOutlineA` 调用）。

## 3. 按需 IAT 挂钩清单（4 组最小集）

在 `DllMain(DLL_PROCESS_ATTACH)` 中扫描 `GetModuleHandleA(NULL)` 全部导入描述符（不因首个匹配提前 `break`，同时兼容按名 INT 与按地址 `FirstThunk`，**目标 EXE 实际导入则挂钩、未导入则自动跳过**，同一份源码通吃 `v1.3`～`v1.6`）：

1. **四重日区/时区/系统语言伪装（`KERNEL32.dll` + `VERSION.dll`）**
   - `GetACP` → 返回 `932`；`IsDBCSLeadByte` → 转发 `IsDBCSLeadByteEx(932, b)`；`CharNextA` → 转发 `CharNextExA(932, s, 0)`；
   - `GetThreadLocale` → 返回 `0x0411`；`GetLocaleInfoA` → 强制使用 LCID `0x0411 | LOCALE_NOUSEROVERRIDE`；
   - `MultiByteToWideChar` / `WideCharToMultiByte` → 收到 `cp == CP_ACP (0)` 或 `CP_THREAD_ACP (3)` 时改写为 `932`；
   - `GetTimeZoneInformation` → 清零结构体，填 `Bias = -540`、**`StandardName = L"東京 (標準時)"`**、**`DaylightName = L"東京 (夏時間)"`**，返回 `TIME_ZONE_ID_UNKNOWN`；
   - `VerQueryValueA` → 先调用系统原函数，若 `key` 不区分大小写等于 `"\\VarFileInfo\\Translation"`，返回静态 `{ 0x0411, 932 }`（4 字节）。
2. **私有校准字体与 GDI 绘字（`GDI32.dll`）**
   - 惰性初始化（`InitOnceExecuteOnce`）按主程序同目录（或约定相对路径）调用 `AddFontResourceExW(L"...\\LGBaseFont-RL.ttf", FR_PRIVATE, NULL)` 私有加载校准字体，无需安装系统字体；
   - `CreateFontA` → 保持原 `nHeight`、权重、斜体、抗锯齿质量与族间距参数不变，将字符集设为 `DEFAULT_CHARSET`、族名统一映射为 `L"LGBaseFontRL"` 并转发 `CreateFontW`——**直接免疫 `REALLIVE.sav` 或注册表残留的 `ＭＳ ゴシック`**；
   - `EnumFontFamiliesA` → 向回调注入 `LGBaseFontRL`（`lfCharSet = SHIFTJIS_CHARSET`、`FIXED_PITCH | FF_MODERN`、`TRUETYPE_FONTTYPE`），避免首次启动「字体设置」列表为空；
   - `GetGlyphOutlineA` → 非 `GGO_GLYPH_INDEX` 时经 `decode_rl_char(ch)` 转为 `wchar_t` 转发 `GetGlyphOutlineW`；
   - `TextOutA` → 经 `decode_rl_to_wide()` 转 UTF-16LE 转发 `TextOutW`。
3. **窗口标题、系统菜单、弹窗与消息（`USER32.dll`）**
   - `CreateWindowExA` → 仍调原函数创建窗口（不改为 `CreateWindowExW`），创建成功且为非子窗、非空标题时立即用 `DefWindowProcW(hwnd, WM_SETTEXT, 0, (LPARAM)wtitle)` 补刷标题，避免 `user32` 的 `W → ACP → A` 有损转码；
   - `DefWindowProcA` → 遇 `WM_SETTEXT` 且 `lParam` 非空时经 `decode_rl_to_wide()` 转发 `DefWindowProcW`；
   - `SetWindowTextA` → 顶层窗口（`!(GetWindowLongW(h, GWL_STYLE) & WS_CHILD)`）经 `decode_rl_to_wide()` 调 `DefWindowProcW(h, WM_SETTEXT, 0, (LPARAM)w)` 绕过 ANSI 类有损转码，子控件转发 `SetWindowTextW` 保证重绘；`SetDlgItemTextA` / `MessageBoxA` 经 `decode_rl_to_wide()` 转发对应 `*W`；
   - `AppendMenuA` / `ModifyMenuA` → 守卫 `!(flags & (MF_BITMAP | MF_OWNERDRAW | MF_SEPARATOR))` 且 `lpNewItem && !IS_INTRESOURCE(lpNewItem)` 时转 `*W`，其余透传原函数；
   - `SendMessageA` / `SendDlgItemMessageA` → 仅对 `WM_SETTEXT`、`CB_ADDSTRING`、`CB_INSERTSTRING`、`LB_ADDSTRING`、`LB_INSERTSTRING` 且 `!IS_INTRESOURCE(lParam)` 时转 `*W`，其余透传。
4. **玩家自由输入回写（`USER32.dll`）**
   - `GetWindowTextA` / `GetDlgItemTextA` → 调 `*W` 后经 `encode_wide_to_rl()`（优先无损 CP932 且不撞静态隧道，否则复用或分配 `0xF8..0xF9` 动态槽位）回填 ANSI 缓冲，支持主角名输入。

## 4. 外置 Manifest 与 `Start.exe` 协同

- **外置 `.manifest` 降权**：若原目录存在 `RealLive.exe.manifest` 或 `Start.exe.manifest` 且含 `requireAdministrator`，仅将其改为 `asInvoker` 解除 UAC 阻塞，不注入 `<activeCodePage>`。
- **`Start.exe` 协同**：若 `Start.exe` 静态导入 `WINMM.dll`，同一 `winmm.dll` 会自动被加载，`Start.ini` 可与核心包共享隧道编码；若旧版 `Start.exe` 未导入 `WINMM.dll`，`Start.ini` 改按目标系统代码页（简体中文 GBK）写入并替换 GBK 不可表示符号（如 `♪`）。
- **可选 PE 内嵌对话框处理**：仅当用户明确要求汉化字体/全屏设置窗或 `Start.exe` 弹窗时，作为独立可选轨处理——只改玩家可见对话框模板（排除 VisualArt's 内部调试菜单与调试窗），原 EXE 走工程知识「本地路径」不入 `.generic`，严禁修改 `.text` 或新增 PE 节，修改后必须实机截图确认控件文字无裁切重叠。

# 隔离副本实机验收与排障协议

1. **隔离与清场**：
   - 在独立隔离副本目录运行，先清除副本上的 `Zone.Identifier` 标记；
   - 启动前检查并结束残留的 `VisualArts_System2000_RealLive` 窗口实例，避免单实例互斥导致测试进程静默返回 `0`；
   - 调试定位具体剧情或选项时，可在隔离副本临时将 `Gameexe.ini` 的 `#INIT_SCREENMODE` 改为 `1`（窗口模式）或改 `#SEEN_START` 跳至目标场景，验收完后严禁把测试配置带入交付物。
2. **后台无打扰截屏**：
   - 支持带 `/WINDOWSTART` 参数窗口化拉起 `RealLive.exe`，将主窗以 `SW_SHOWNOACTIVATE` + `HWND_BOTTOM` 置于底序，使用 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 截屏，避免抢占焦点或误抓前景窗口。
3. **双存档态与字体度量核验**：
   - 分别用空 `SAVEDATA/` 与一份写入了 `ＭＳ ゴシック` 的旧 `REALLIVE.sav` 副本启动测试，验证两种状态下画面均由 `LGBaseFontRL` 渲染且无乱码；
   - 通过 `ws.emitImage()` 肉眼检查对白、姓名框、选项与窗口标题：若个别字号仍有轻微偏上/剃头，微调 `calibrateTtfFont()` 的 `ascentRatio`/`descentRatio` 参数重跑验收（禁止通过盲改 `CreateFont` 字号凑高度）。
4. **已验证边界声明**：
   - 默认主路线针对简体中文 Windows（`ACP = 936`）免转区直启实机验证；若未在全局 `UTF-8 (65001)` 或其他语系系统上实机验证，交付说明须如实界定。

# 无 DLL 降级边界

仅当用户明确拒绝放置任何代理 DLL 时启用，且必须在交付说明中如实告知全部局限：

- 无法绕过 RealLive `v1.6+` 的 `VerQueryValueA` 系统语言检查与日文时区名校验，玩家仍须自行配置日文非 Unicode 区域与东京时区（或外部转区环境）；
- 无法拦截 `REALLIVE.sav` 字体持久化，玩家须手动安装改写 `cmap` 的定制字体并在游戏内手动切换；
- 字节码内的 `#\x01\x04\x00\x00` 副标题、`#\x01\x04\x21\x05` 输入提示与 `Gameexe.ini` 原生菜单不走正文定制字体，只能退回 CP932 可表示字集，存在缺字或繁简妥协。
