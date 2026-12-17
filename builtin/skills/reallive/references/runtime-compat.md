本文提供 RealLive（实证范围 `v1.3.9.5`～`v1.6.5.9`）专属五层故障面、32 位 `winmm.dll` 专属挂钩清单、外置 Manifest / `Start.exe` 协同及实机验收细则。通用字体铁律、三阶跨代码页原则、`buildProxyScaffold()` 脚手架与编译通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、RealLive 专属五层故障面

RealLive 为 32 位 MSVC ANSI 引擎，全代静态导入 `WINMM.dll` 并走 GDI（`CreateFontA`/`GetGlyphOutlineA`/`TextOutA`/`EnumFontFamiliesA`）绘字与 Win32 ANSI 控件。在非日区 Windows 下存在 5 层独立故障面：

|故障层|实证根因|典型表现|
|---|---|---|
|**1. 四重日区/时区/语言锁**|`v1.5+`/`v1.6+` 依次校验 `GetACP`/`GetThreadLocale`/`GetLocaleInfoA`、`GetTimeZoneInformation`（不仅查 `Bias == -540`，还查 `StandardName` 含日文「東京」）与 `VerQueryValueA("\\VarFileInfo\\Translation")`（校验系统 DLL 语言 `0x0411`）|静默退出码 `0`、弹 `"This Game is Japan Only"` 或 `日本語版Windows判定`；便携 LE 返回 `"东京标准时间"`→`?京?准??` 同样被拒|
|**2. 进程内编码分裂**|主窗标题、`Start.ini` 与字节码动态副标题 `#\x01\x04\x00\x00` 走系统 `ACP`，向 `Gameexe.ini` 直写 GBK 会破坏 SJIS 引号扫描|标题栏乱码，或启动报「半角コードの途中で改行」|
|**3. 私有字体过滤与 `REALLIVE.sav` 劫持**|`EnumFontFamiliesA(SHIFTJIS_CHARSET)` 会过滤私有中文字体；游戏把旧字体名（如 `ＭＳ ゴシック`）持久化在 `SAVEDATA/REALLIVE.sav` 或 `#REGNAME` 注册表|字体列表为空，或旧档无视默认字体继续用 `ＭＳ ゴシック` 把隧道字节渲染成生僻字|
|**4. 高 Ascent 字体剃头**|未校准 `LGBaseFont` 的 `usWinAscent` 比 `ＭＳ ゴシック` 高近 50%，直接喂给 `GetGlyphOutlineA` 会顶出日文字格；在 Hook 内盲缩字号又会破坏像素对齐|对白与选项汉字上沿被切平（剃头）或发虚|
|**5. UAC 阻塞与单实例互斥**|外置 `RealLive.exe.manifest` / `Start.exe.manifest` 默认声明 `requireAdministrator`；主窗类 `VisualArts_System2000_RealLive` 单实例互斥|普通权限或测试脚本无法拉起，或残留旧进程导致新实例直接返回 `0`|

# 二、32 位 `winmm.dll` 专属挂钩清单

使用 `generic-package` 的 `scripts/proxy-dll.mjs` 生成全量转发骨架与通用核心 `lg_proxy_core.h`（`buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: true })`），并将 `encoding.mjs` 导出的静态隧道表头 `#include` 编进 DLL（**追加 `-lversion` 链接参数**）。

在 `hooks.c` 的 `lg_proxy_on_attach()` 中调用 `lg_tunnel_init()`，再对 `GetModuleHandleA(NULL)` 经 `lg_patch_iat()` 按需挂钩以下 4 组 API（目标 EXE 未导入的项自动跳过，一份源码通吃 `v1.3`～`v1.6`）：

1. **四重日区/时区/系统语言伪装（`KERNEL32.dll` + `VERSION.dll`）**
   - `GetACP` → 返回 `932`；`IsDBCSLeadByte` → 转发 `IsDBCSLeadByteEx(932, b)`；`CharNextA` → 转发 `CharNextExA(932, s, 0)`；
   - `GetThreadLocale` → 返回 `0x0411`；`GetLocaleInfoA` → 强制 LCID `0x0411 | LOCALE_NOUSEROVERRIDE`；
   - `MultiByteToWideChar` / `WideCharToMultiByte` → 收到 `cp == CP_ACP (0)` 或 `CP_THREAD_ACP (3)` 时改写为 `932`；
   - `GetTimeZoneInformation` → 清零后填 `Bias = -540`、`StandardName = L"東京 (標準時)"`、`DaylightName = L"東京 (夏時間)"`，返回 `TIME_ZONE_ID_UNKNOWN`；
   - `VerQueryValueA` → 先调原函数，若 `key` 不区分大小写等于 `"\\VarFileInfo\\Translation"`，返回静态 4 字节 `{ 0x0411, 932 }`。
2. **私有校准字体与 GDI 绘字（`GDI32.dll`）**
   - `CreateFontA` → 调 `lg_load_private_font(L"LGBaseFont-RL.ttf")`；保持原 `nHeight`、权重、斜体、质量与族间距参数不变，将字符集设为 `DEFAULT_CHARSET`、族名统一映为 `L"LGBaseFontRL"` 后转发 `CreateFontW`（**天然免疫 `REALLIVE.sav` 残留的 `ＭＳ ゴシック`**）；
   - `EnumFontFamiliesA` → 向回调注入 `LGBaseFontRL`（`lfCharSet = SHIFTJIS_CHARSET`、`FIXED_PITCH | FF_MODERN`、`TRUETYPE_FONTTYPE`），避免「字体设置」列表为空；
   - `GetGlyphOutlineA` → 非 `GGO_GLYPH_INDEX` 时经 `lg_tunnel_decode_char(ch)` 转发 `GetGlyphOutlineW`；
   - `TextOutA` → 经 `lg_tunnel_decode_to_wide()` 转发 `TextOutW`。
3. **窗口标题、系统菜单、弹窗与消息（`USER32.dll`）**
   - `CreateWindowExA` → 仍调原函数创建 ANSI 窗口，非子窗且标题非空时立即经 `lg_set_ansi_window_title_w()` 补刷标题；
   - `DefWindowProcA` → `WM_SETTEXT` 且 `lParam` 非空时经 `lg_tunnel_decode_to_wide()` 转发 `DefWindowProcW`；
   - `SetWindowTextA` → 顶层窗口走 `lg_set_ansi_window_title_w()`，子控件转发 `SetWindowTextW`；`SetDlgItemTextA` / `MessageBoxA` 转发对应 `*W`；
   - `AppendMenuA` / `ModifyMenuA` → 守卫 `!(flags & (MF_BITMAP | MF_OWNERDRAW | MF_SEPARATOR))` 且 `lpNewItem && !IS_INTRESOURCE(lpNewItem)` 时转 `*W`，其余透传；
   - `SendMessageA` / `SendDlgItemMessageA` → 仅对 `WM_SETTEXT`、`CB_ADDSTRING`、`CB_INSERTSTRING`、`LB_ADDSTRING`、`LB_INSERTSTRING` 且 `!IS_INTRESOURCE(lParam)` 时转 `*W`，其余透传。
4. **玩家自由输入回写（`USER32.dll`）**
   - `GetWindowTextA` / `GetDlgItemTextA` → 调 `*W` 后经 `lg_tunnel_encode_from_wide()` 回填（动态占用 `0xF8..0xF9` 槽），支持主角名 `％Ａ`/`％Ｂ` 输入。

# 三、外置 Manifest、`Start.exe` 与可选 PE 对话框

- **外置 `.manifest` 降权**：存在 `RealLive.exe.manifest` 或 `Start.exe.manifest` 且含 `requireAdministrator` 时，仅改为 `asInvoker`，**严禁注入 `<activeCodePage>`**。
- **`Start.exe` 协同**：若 `Start.exe` 静态导入 `WINMM.dll`，自动共享同目录 `winmm.dll`，`Start.ini` 走隧道编码；若旧版 `Start.exe` 不导入 `WINMM.dll`，`Start.ini` 改按目标系统代码页（如 `GBK`）写入并替换表外符号（如 `♪`）。
- **可选 PE 内嵌对话框**：仅用户明确要求汉化设置窗或 `Start.exe` 弹窗时作为独立可选轨，只改玩家可见模板（排除内部调试菜单/窗体），严禁修改 `.text` 或新增 PE 节，改后须实机截图核对无裁切。

# 四、RealLive 专属实机验收要点

遵循 `generic-package` `references/win32-compat.md` 排障通则，并补充以下 RealLive 专属操作：

1. **防单实例静默退出**：启动前结束残留的 `VisualArts_System2000_RealLive` 窗口实例；支持带 `/WINDOWSTART` 参数窗口化拉起。
2. **场景跳转定位**：调试特定剧情/选项时，可在隔离副本临时改 `Gameexe.ini` 的 `#INIT_SCREENMODE = 1` 或 `#SEEN_START`，交付物严禁保留测试配置。
3. **双存档态与度量微调**：用空 `SAVEDATA/` 与写入了 `ＭＳ ゴシック` 的旧 `REALLIVE.sav` 副本各跑一次，经 `ws.emitImage()` 验收；若个别字号仍有轻微偏上/剃头，微调 `calibrateTtfFont()` 的 `ascentRatio`/`descentRatio` 重验（禁止在 `CreateFont` 里盲改字号凑高度）。
4. **无 DLL 降级边界**：仅当用户明确拒绝任何代理 DLL 时止损并如实披露——无法绕过 `v1.6+` 日区/时区/`VerQueryValueA` 检查，无法拦截 `REALLIVE.sav` 字体持久化，且副标题/输入框/原生菜单受限于 `CP932` 字符集。
