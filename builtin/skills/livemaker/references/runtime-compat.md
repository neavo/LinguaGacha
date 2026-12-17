本文提供 LiveMaker 专属四层故障面、32 位 `winmm.dll`（Delphi PE IAT + 私有校准 `LGBaseFont-LM.ttf`）专属挂钩细则与静默卡死排障方法。通用字体铁律、三阶跨代码页原则、`buildProxyScaffold()` 脚手架、编译命令与排障通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、LiveMaker 专属四层故障面

LiveMaker 为 32 位 Delphi ANSI/MBCS 引擎，跨代码页运行（简中 `ACP = 936` 或 UTF-8 `ACP = 65001`）存在 4 层独立故障面，解决一层不会自动解决其余三层：

|故障层|实证根因|典型表现|
|---|---|---|
|**1. 内部 `CP932` 路径与脚本解析**|调 `CharUpperBuffA`/`CompareStringA`/`IsDBCSLeadByte` 处理归档日文路径与 `.lpm`；在 `65001` 下 `CP932` 字节被破坏|启动报 `スタートページがありません`、主菜单零按钮或片头后无响应|
|**2. 外部磁盘自身路径**|部分 LiveMaker 3.x 硬编码 `MultiByteToWideChar(932)` 调 `GetFileAttributesW`/`FindFirstFileW`|游戏放含非 `CP932` 简体字目录时打不开自身|
|**3. 字体枚举与 GDI 字符集**|先调 `EnumFontsA` 按 `CP932` 查找 4 个日文标准字体，中文系统常匹配失败并静默抛 Delphi 异常 `0x0EEDFADE`（`標準フォントがインストールされていません`）；另在 PE/`live.lpb`/`.lsb` 硬编码 `SHIFTJIS_CHARSET (0x80)`|停在背景图、零菜单按钮（原版亦复现）；或正文满屏豆腐块 `□`/假名乱码|
|**4. ANSI 拆字与原生窗口/标题**|部分 3.x 经硬编码 `MultiByteToWideChar(932)` 直调 `SetWindowTextW`/`MessageBoxW`；右键菜单与状态栏走 ANSI 遍历|正文正常但窗口标题、右键菜单或状态栏变 `????????` 或错字|

> **严禁路线**：不修改 PE 机器码跳板，也禁止使用外置 `<activeCodePage>ja-JP</activeCodePage>` 清单作为跨代码页交付方案（详见 `generic-package` 的 `references/win32-compat.md`）。

# 二、32 位 `winmm.dll` 专属挂钩清单

使用 `generic-package` 的 `scripts/proxy-dll.mjs` 生成全量 193 导出转发骨架与 `lg_proxy_core.h`（`buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: false })`）。LiveMaker 的 Delphi 主程序常含 `OriginalFirstThunk == 0` 与重复 DLL 导入描述符，`lg_patch_iat()` 已原生兼容这两项特征。

在 `hooks.c` 中落实以下 5 组专属挂钩：

1. **动态加载 `live.dll` 延迟补挂（`KERNEL32.dll`）**
   - 主程序静态导入表常不含 `live.dll`（运行时经 `LoadLibraryA` 加载）；若需挂钩 `live.dll` 内部 API，拦截 `LoadLibraryA`/`LoadLibraryExA` 在加载完成后对其再调一次 `lg_patch_iat()`。
2. **私有校准 `LGBaseFontLM` 与日文字体别名注入（`GDI32.dll`）**
   - `EnumFontsA` → 代理回调首次收到 `(dwType & TRUETYPE_FONTTYPE) && lplf->lfFaceName[0] != '@'` 时，用局部标记**仅注入一次** 4 个 `CP932` 字节族名：`ＭＳ ゴシック`、`ＭＳ Ｐゴシック`、`ＭＳ 明朝`、`ＭＳ Ｐ明朝`，显式填 `lfCharSet = SHIFTJIS_CHARSET`、`tmCharSet = SHIFTJIS_CHARSET`、`dwType = TRUETYPE_FONTTYPE`；原回调返回 `0` 时立即停止并返回 `0`。
   - `CreateFontA` / `CreateFontIndirectA` → 调用 `lg_load_private_font(L"LGBaseFont-LM.ttf")`；私有字体就绪时设为 `DEFAULT_CHARSET`、族名统一映为 `L"LGBaseFontLM"` 并转发 `*W`（私有字体缺失时安全回退 `L"SimHei"` + `GB2312_CHARSET`）。
3. **GDI 与窗口 `A → W` 桥接（`GDI32.dll` + `USER32.dll`）**
   - 拦截 `GetGlyphOutlineA`、`ExtTextOutA`、`DrawTextA`、`GetTextExtentPointA`/`GetTextExtentPoint32A`、`SetWindowTextA`、`SendMessageA(WM_SETTEXT)`、`DefWindowProcA(WM_SETTEXT)`、`MessageBoxA`，按目标代码页（如 `936`）经 `MultiByteToWideChar` 转 UTF-16LE 转发 `*W`；对 ANSI 顶层窗设置或刷新标题（含 `CreateWindowExA` 返回后补刷）一律调 `lg_set_ansi_window_title_w()`。
   - **`GetGlyphOutlineA` 双字节还原**：`uChar > 0xFF` 时高字节 `(uChar >> 8) & 0xFF` 为首字节、低字节 `uChar & 0xFF` 为尾字节，拼 2 字节后再转 `wchar_t` 传给 `GetGlyphOutlineW`。
   - **保护 PE 原生顶部工具栏**：识别固定短串（如 `終了`、`画面切替`）保持 `CP932` 解码或映射译文，避免被目标编码错解为乱码。
4. **LiveMaker 3.x `W` 版标题/弹窗还原（仅当 PE 导入 `SetWindowTextW`/`MessageBoxW` 时启用）**
   - 透传挂钩 `MultiByteToWideChar`，用小型环形缓存记录近期 `CP == 932 || CP == CP_ACP` 的 `(原字节, 输出宽串)`；在 `SetWindowTextW`/`MessageBoxW` 命中缓存宽串时，将原字节改按目标代码页重新解码为 UTF-16LE。
5. **内部路径大小写保护与双字节拆字边界（`USER32.dll`）**
   - 拦截 `CharUpperBuffA`/`CharLowerBuffA`，仅转换 ASCII 字母并跳过 DBCS 双字节，保护 `ACP = 65001` 下的内部 `CP932` 路径。
   - **慎改全局 `IsDBCSLeadByte` / `CharNextA`**：盲目扩展首字节至 `0x81..0xFE` 在部分 LiveMaker 2 构建中会截断右键菜单或误吞半角片假名 `0xA1..0xDF`；确需启用须实机核验右键菜单与路径均正常。

# 三、LiveMaker 专属静默卡死排障

遵循 `generic-package` `references/win32-compat.md` 排障通则，遇进程存活、无弹窗却停在背景图时：

- 先核查标题脚本是否存在 `<PG>` 等待点击推进，并用未修改原版置于纯 ASCII 路径同环境对照；
- 在探针版 `winmm.dll` 中挂钩 `SetFilePointer` 追踪归档读取，并注册 `AddVectoredExceptionHandler` 捕获被事件循环吞掉的 Delphi 异常 `0x0EEDFADE`，核对是否指向缺字（`標準フォントがインストールされていません`）或缺失脚本（交付前务必移除探针）。
