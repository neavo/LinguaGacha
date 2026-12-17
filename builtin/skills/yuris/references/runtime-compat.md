本文提供 YU-RIS（实证范围 `v466`～`v488`）专属四层故障面、32 位 `version.dll` 专属挂钩细则与后台排障要点。通用字体铁律、三阶跨代码页原则、`buildProxyScaffold()` 脚手架与编译通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、YU-RIS 专属四层故障面

YU-RIS 为 32 位 MSVC ANSI 引擎，内部完全靠 `.data` 中的 256B `SJIS_LEAD_TABLE` 拆双字节（不调 `IsDBCSLeadByte`），绘字全程仅经 1 处 `TextOutA` 逐字（1–2 字节）绘至 1-bit DIB（等宽按字节数算宽，比例字体直接扫 DIB 像素算宽），且主程序无 `GetACP()` 启动强校验。在非日区 Windows 下存在 4 层独立故障面：

|故障层|实证根因|典型表现|
|---|---|---|
|**1. GDI 绘字解码**|`CreateFontIndirectA` 硬编码 `DEFAULT_CHARSET (1)`，`TextOutA` 传 1–2 字节 `CP932`；在 `936` 按 GBK 错解、在 `65001` 成非法 UTF-8|正文乱码或空白；直接写裸 GBK 会把 `0xA1..0xDF` 首字节汉字拆成半角片假名|
|**2. 字体枚举与默认槽位**|`EnumFontFamiliesExA` 回调硬比 `elfScript == CP932("日本語")`，并依次匹配 `ＭＳ ゴシック` 等 5 个日文名；中文系统全败|设置页无可选字体，8 个字体槽退化为系统默认 `[0]`|
|**3. 原生窗口、菜单与弹窗**|`CreateWindowExA`、`SetWindowTextA`、`SendMessageA(WM_SETTEXT)`、`MessageBoxA`、`InsertMenuItemA`、`GetWindowTextA` 全走 ANSI 接口|标题栏、系统菜单、弹窗与主角名框 `IDD_YSI` 乱码|
|**4. 非 ASCII 目录与只读检测**|启动调 `GetModuleFileNameA` + `SJIS_LEAD_TABLE` 规范路径，并调 `GetTempFileNameA` 检测目录可写性|游戏放日文或中日混排目录时误报只读介质或打不开封包|

# 二、32 位 `version.dll` 专属挂钩清单

检查主程序 PE 确认 32 位且静态导入 `VERSION.dll`（极少数未导入时改选 `WINMM.dll`）。经 `generic-package` 的 `scripts/proxy-dll.mjs` 生成全量 17 导出转发骨架与 `lg_proxy_core.h`（`buildProxyScaffold({ dllName: "version.dll", enableTunnel: true })`），并将 `encoding.mjs` 导出的静态隧道表头 `#include` 编进 DLL（隧道码位自动避开 `0x81..0x84` 符号区——引擎对 `0x81 0x92` 存在特判且 `0x81 0x40` 为全角空格）。

在 `hooks.c` 的 `lg_proxy_on_attach()` 中调用 `lg_tunnel_init()`，再经 `lg_patch_iat()` 挂钩以下 5 组 API 并落实对应排雷点：

1. **私有校准 `LGBaseFontYR` 与 GDI 绘字（`GDI32.dll`）**
   - `TextOutA` → 经 `lg_tunnel_decode_to_wide()` 转发 `TextOutW`（1-bit DIB 测宽与 4× 抗锯齿自动生效）。
   - `CreateFontIndirectA` → 调 `lg_load_private_font(L"LGBaseFont-YR.ttf")`；复制 `LOGFONTA` 至 `LOGFONTW`、设为 `DEFAULT_CHARSET`：
     - 私有字体就绪且原族名为空或命中常见日文默认族名（含 `ゴシック`、`Gothic`、`明朝`、`Mincho`、`Meiryo`、`メイリオ`、`Yu `、`游`）时，统一映射为 `L"LGBaseFontYR"`；
     - 玩家在设置页手动选择的其他已安装中文字体名经 `lg_tunnel_decode_to_wide()` 透传（私有字体意外缺失时回退 `SimHei`/`SimSun` + `GB2312_CHARSET`），最后转发 `CreateFontIndirectW`。
   - `EnumFontFamiliesExA` → YU-RIS 按 `lfPitchAndFamily & 3 == 1`（`FIXED_PITCH`）分流等宽计算与 DIB 比例测宽，且默认槽位依次匹配 `ＭＳ ゴシック`、`標準ゴシック`、`ＭＳ Ｐゴシック`、`ＭＳ 明朝`、`標準明朝`：
     - 首次遇到非 `@` 竖排 TrueType 字体时，用局部标记**仅注入一次** 4 个 CP932 族名（`ＭＳ ゴシック`、`ＭＳ Ｐゴシック`、`ＭＳ 明朝`、`ＭＳ Ｐ明朝`），`elfScript` 填 CP932 `"日本語"`、`lfCharSet = SHIFTJIS_CHARSET`，分别填入 `FIXED_PITCH | FF_MODERN`、`VARIABLE_PITCH | FF_MODERN`、`FIXED_PITCH | FF_ROMAN`、`VARIABLE_PITCH | FF_ROMAN`；
     - 同时把枚举到的 `GB2312_CHARSET` 非 `@` 字体 `elfScript` 也标为 CP932 `"日本語"`，保留玩家在设置页切换系统字体的自由度。
2. **标题栏二次覆写防护（`USER32.dll`）**
   - YU-RIS 在 `CreateWindowExA` 后会再发 `SendMessageA(hwnd, WM_SETTEXT, ...)` 覆写标题；必须同时挂钩 `CreateWindowExA`（返回后补刷）、`SetWindowTextA`、`SendMessageA(WM_SETTEXT)` 与 `DefWindowProcA(WM_SETTEXT)`，对 ANSI 窗口统一调用 `lg_set_ansi_window_title_w()`。
3. **`InsertMenuItemA` 44B 结构体与分隔符守卫（`USER32.dll`）**
   - 老版 MSVC 传入的 `MENUITEMINFOA` 可能仅 44 字节，且 `MFT_SEPARATOR` 因 `MFT_STRING == 0` 易被误当字符串解引用导致新版（如 `v488`）卡死在隐藏窗。
   - 必须守卫 `lpmii && lpmii->cbSize >= 44`，仅在满足以下全部条件时转为 `MENUITEMINFOW` 调 `InsertMenuItemW`（仅 `cbSize >= sizeof(MENUITEMINFOA)` 时复制 `hbmpItem`），其余一律透传原函数：
     - `(fMask & MIIM_STRING)` 或 `(fMask & MIIM_TYPE) && !(fType & (MFT_BITMAP | MFT_SEPARATOR | MFT_OWNERDRAW))`；
     - `dwTypeData && !IS_INTRESOURCE(dwTypeData)`。
4. **弹窗与输入框（`USER32.dll`）**
   - `MessageBoxA` → 经 `lg_tunnel_decode_to_wide()` 转发 `MessageBoxW`；
   - `GetWindowTextA` → 调 `GetWindowTextW` 后经 `lg_tunnel_encode_from_wide()` 回填（自动防与静态隧道碰撞并复用 `0xF8..0xF9` 动态槽），兜底 `IDD_YSI` 主角名输入。
5. **非 ASCII 路径与只读检测防护（`KERNEL32.dll`）**
   - `GetModuleFileNameA` → 调 `GetModuleFileNameW`，路径含非 ASCII 时经 `lg_tunnel_encode_from_wide()` 编入隧道安全通过 `SJIS_LEAD_TABLE`；
   - 桥接 11 个文件/目录 API：`CreateFileA`、`FindFirstFileA`（返回文件名经 `lg_tunnel_encode_from_wide()` 回写）、`CreateDirectoryA`、`RemoveDirectoryA`、`DeleteFileA`、`GetFileAttributesA`、`SetCurrentDirectoryA`、`MoveFileA`、`CopyFileA`、`GetTempFileNameA`、`GetFullPathNameA`（`lpFilePart` 按回填后的隧道串找末个 `\`）；仅路径含非 ASCII 字节时先试 `*W`，失败或纯 ASCII 回落原函数。若外部视频或 Flash 媒体含日文文件名打不开，再按需检查 `MultiByteToWideChar(CP_ACP)`。

# 三、YU-RIS 专属排障要点与降级边界

遵循 `generic-package` `references/win32-compat.md` 排障通则，并留意以下专属约束：

- **D3D9 与隐藏桌面**：Direct3D 9 在隐藏的 `CreateDesktop` 桌面上会报 `[Direct3Dエラー]`，不要用隐藏桌面启动常规完整游戏（仅做无交互绘图实验时，临时副本 `yscfg.dat` 偏移 32 写入小端 `3` 可切换图形模式）。
- **卡死定位**：挂 `version.dll` 后进程卡在隐藏窗口不出主界面时，优先二分检查 `InsertMenuItemA` 结构体守卫与文件 API 的非 ASCII 判定。
- **已验证边界**：`v466`～`v488` 在简体中文 Windows（`ACP = 936`）及进程级 `UTF-8` 清单、日文及中日混排目录下均已实证；未在整机切换全局 `65001` 重启、原生非中日 Windows 或 `v466` 以下旧版实测，交付时按实说明。
- **无 DLL 降级边界**：仅当用户明确拒用任何代理 DLL 时止损并如实披露——无法解决原生标题栏、系统菜单、`MessageBoxA`、非 ASCII 目录只读检测与主角名自由输入，且高度绑定单一系统代码页并要求用户手动安装改 `cmap` 字体。
