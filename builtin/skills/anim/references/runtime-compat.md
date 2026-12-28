本文提供 ANIM / CROWD 引擎专属底层特征、32 位 `winmm.dll` 挂钩规格（由 `buildAnimHooksC()` 一键生成）、单文件虚拟封装隔离导出协议与实机排障要点。跨代码页通则、`lg_proxy_core.h` 公共原语、编译命令与隔离目录安全红线见 `generic-package` 的 `references/win32-compat.md`。

# 一、ANIM / CROWD 专属底层特征与故障面

经 2013～2026 外置脚本全代与单文件虚拟封装主程序实证，ANIM / CROWD 为 32 位 MSVC Win32 + Direct3D 9 ANSI 引擎，全代静态导入 `WINMM.dll`，核心故障面如下：

|底层特征|实证表现与风险|本技能对策|
|---|---|---|
|硬编码 SJIS 双字节判定|以 `(b >= 0x81 && b <= 0x9F) || (b >= 0xE0)` 拆双字节，`0x8140` 处理全角空格|SJIS 隧道 `0xF0..0xF7` 全部落入合法双字节区间，**0 字节改主程序**|
|单入口 GDI 绘字 + 半角 `lfWidth`|正文走 `CreateFontIndirectA` + `GetGlyphOutlineA`（大端 `(b0 << 8) | b1` 传 `uChar`）；引擎常向 `CreateFontIndirectA` 传半角 `lfWidth`，直接换中文字体会导致**汉字横向压扁**|映射到 `LGBaseFontAN` 时**必须置 `lfw.lfWidth = 0`**；`GetGlyphOutlineA` 透传 `GGO_GLYPH_INDEX`|
|Config 字体列表硬查 CP932 `ＭＳ ゴシック`|`MOSysConfig` / `MOStageConfig` 调 `EnumFontFamiliesA` 枚举字体并在多处硬编码查找 CP932 字节的 `ＭＳ ゴシック`；简体中文 Windows（`ACP = 936`）缺失该条目会触发 `std::out_of_range` **打开 Config 直接崩溃**|挂钩 `EnumFontFamiliesA`，主动补报 CP932 `ＭＳ ゴシック` 与 `LGBaseFontAN` TrueType 条目|
|禁用 `SHook_ANIM.ini` 硬改 EXE|实测其 9 条特征码跨代大半失配、对单文件虚拟封装完全失效，直写 `GBK` 丢日文符号且在 `ACP = 65001` 下乱码|统一走 32 位 `winmm.dll` 代理，严禁硬改主程序字节码|
|单文件虚拟封装（如 Enigma）|运行时动态初始化原程序 IAT，经 `ntdll` 虚拟文件系统提供内嵌脚本；另易与本机 MacType 等全局 GDI 注入冲突致启动秒崩 `0xC0000005`|统一通过 `lg_hook_api()` 挂载；只读打开脚本时由 `CreateFileA` 重定向至 `lg_patch/` 压过虚拟文件|

# 二、32 位 `winmm.dll` 挂钩规格与 `buildAnimHooksC()`

正式代理源码一律调用 `anim.mjs` 的 `buildAnimHooksC(options)` 生成（不再手写 C 钩子），配合 `buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: true })` 与 `tunnel.exportTunnelCHeader()` 编译。

## 选项说明

|选项|默认值|用途|
|---|---|---|
|`fontFile`|`"LGBaseFont-AN.ttf"`|主程序同级目录下的私有校准字体文件名|
|`fontFamily`|`"LGBaseFontAN"`|校准字体独立族名（须与 `calibrateTtfFont` 一致）|
|`windowTitle`|`""`|译后主窗中文标题（非空时对首个顶层主窗及匹配原标题的弹窗无损覆写，0 字节改 EXE）|
|`enablePatchRedirect`|`false`|单文件虚拟封装版设为 `true`，启用 `CreateFileA` → `lg_patch\` 只读重定向|
|`enablePathBridge`|`false`|游戏可能置于中日混排非 ASCII 路径时按需设为 `true`|

## 内置挂钩清单（统一经 `lg_hook_api()` 挂载）

|系统库|挂钩 API|ANIM 专属行为|
|---|---|---|
|`gdi32.dll`|`EnumFontFamiliesA`|无筛选条件时补报 CP932 `ＭＳ ゴシック` 与 `fontFamily`（防 Config 界面崩溃）；指定字体名时仅对日文默认字体或 `fontFamily` 放行，其余透传原函数|
|`gdi32.dll`|`CreateFontIndirectA`|私有加载 `fontFile`；空名或常见日文默认族名（`ゴシック`/`Gothic`/`明朝`/`Mincho`/`Meiryo`/`メイリオ`/`Yu `/`游`）映射为 `fontFamily` 并**强制 `lfWidth = 0`**（缺失时回退 `SimHei` + `GB2312_CHARSET`），其余系统 UI 字体透传|
|`gdi32.dll`|`GetGlyphOutlineA`|`GGO_GLYPH_INDEX` 原样透传，余下经 `lg_tunnel_decode_char()` 转发 `GetGlyphOutlineW`|
|`gdi32.dll`|`TextOutA`|512 宽字符栈缓冲 + 超长动态堆扩展，经隧道解码转发 `TextOutW`（兜底脚本错误提示）|
|`user32.dll`|`CreateWindowExA`、`DefWindowProcA`、`SetWindowTextA`、`MessageBoxA`|仅锁定顶层主窗（非子窗、带标题栏、无父窗、非工具窗）为 `g_main_hwnd` 并记录原标题；经 `lg_set_ansi_window_title_w()` 防乱码，传入 `windowTitle` 时无损替换主窗与匹配弹窗标题|
|`kernel32.dll`|`CreateFileA`（仅虚拟封装版）|只读打开 `*_sce.dat` / `*_define.dat` / `*.gax` 时，以宽路径检查 `<主程序目录>\lg_patch\<文件名>`（兼容含日文等非 GBK 路径），存在真实文件则直调 `CreateFileW` 绕过虚拟文件系统|

# 三、单文件虚拟封装隔离导出协议与降级边界

当 `inspectAnimExe()` 判定为 `anim-virtual-bundle` 且 `importsWinmm === true`、根目录缺失外置 `*_sce.dat`/`*_define.dat` 时，按以下 3 步 0 字节改 EXE 导出底稿：

1. **建安全隔离副本**：按 `win32-compat.md` 在 `work/` 建独立目录，复制主程序 `.exe` 与 `emotedriver.dll`；若用目录联接挂接 `bgm/`、`cg/`、`movie/`、`voice/`，务必记清全部联接路径，清场前先逐个解除联接。
2. **编译并运行双通道隔离导出 DLL**：
   - 从目录线索推导候选脚本前缀 `prefixes`（如 `voice/<prefix>_wave.pck` 去掉 `_wave.pck`，以及主程序名去掉 `_trial`/版本号等）；
   - 调用 `buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: false })` 与 `buildVirtualExportHooksC(dumpDir, { prefixes })` 编出临时 `winmm.dll` 放入隔离目录并启动主程序；
   - **双通道与路径兼容**：通道 1 被动拦截引擎打开的 `*_define.dat` / `*_sce.dat` 并在 `CreateWindowExA` 顺手写入 `window_title.txt`（UTF-8）；通道 2 在首次命中 `psbpack.dat` / `*_wave.pck` / `.gax` / `.eog` 时按相对路径与主程序目录双路试探 `prefixes` 导出（抢在外部注入冲突前完成），全部写盘走宽路径 `CreateFileW` 免疫中文目录；拿到双档或完成探测且已导出 `*_sce.dat` 后自动退出（兼容无 `*_define.dat` 作品）。
3. **校验、标题兜底与清场**：
   - 用 `readSce()` / `scanDefineStrings()` 核验导出底稿完整合法后冻结进 `.generic` 包；主窗标题优先读取 `window_title.txt`，未生成时回退 `inspectAnimExe().productName`；
   - **先逐个解除全部媒体目录联接**，再删除临时隔离目录与导出辅助 DLL（交付物严禁包含导出逻辑）。

**降级边界**：若主程序未静态导入可用代理 DLL 或运行环境受限无法完成隔离导出，如实说明缺口并请用户提供外置 `*_sce.dat`/`*_define.dat` 或未封装版本；用户明确拒用代理 DLL 时止损披露局限。

# 四、ANIM 专属实机排障要点

1. **Enigma 虚拟封装双击无反应 / `0xC0000005` 秒崩（MacType 冲突）**：先不放 `winmm.dll` 同环境直启原版主程序对照；若原版同样秒退，重点排查系统是否运行 MacType 等全局 GDI 字体渲染注入（将隔离副本临时改名为 MacType `[UnloadDll]` 排除名或暂停 MacType 服务即可复核是否为环境冲突）。
2. **分辨率门槛**：部分中后期作启动校验桌面分辨率（如 `>= 1024x768` 或 `>= 1280x720`）。
3. **文字截断定位**：若进游戏后某句起后续全部剧情/选项空白或回退，核查 `*_sce.dat` 是否混入空串 `""` 或单串字节超出 `960 B` 上限。
4. **度量微调**：若个别字号出现轻微剃头或切底，微调 `calibrateTtfFont()` 的 `ascentRatio` / `descentRatio`（默认 `0.86 / 0.14`）重验。
