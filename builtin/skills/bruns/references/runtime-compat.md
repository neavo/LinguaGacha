本文提供 Bruns 引擎（2007 VC80 ～ 2012 VC90）专属编码管线实证、默认零 DLL 统一基线重绘 4 条铁律、按需可选 32 位 `winmm.dll` 增量挂钩与实机排障要点。通用字体铁律、三阶跨代码页原则、`buildProxyScaffold()` 脚手架与编译通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、引擎编码管线与代码页矩阵

经三代反汇编与实机验证，Bruns 具备四项决定性底层特征：

- **内部全 UTF-16、入口硬编码 `CP_ACP = 0`**：词法器运行在 UTF-16 上（双引号内不处理 `\` 转义），窗口与弹窗全调 `*W` API；但 `FromSJIS_raw`/`ToSJIS_raw` 与点阵建表循环全硬编码 `MultiByteToWideChar(CP_ACP = 0, ...)`。
- **点阵建表跳过 `0xA0..0xDF`**：启动仅遍历 `0x8140..0x8FFF`（`ff_00`）、`0x9000..0x9FFF`（`ff_01`）、`0xE000..0xEFFF`（`ff_02`）与 ASCII `0x20..0x80`（`ff_03`），原生 GB2312 一级汉字（`0xB0A1..0xD7F9`）落入盲区。
- **两代字体后端差异**：2007 代无 GDI 后端；2009–2012 代虽有 GDI 模式（`:font-0-type 0`），但 `CreateFontW` 硬编码 `SHIFTJIS_CHARSET (0x80)` 且按 `half_cnt * height / 2` 硬算缓冲宽，**严禁不挂钩 `CreateFontW` 裸切 `:font-0-type 0`**（会导致 `MS Gothic` + `SimSun` 混排且未译日文全乱码）。
- **路径基本 Wide 化**：含简体中文的游戏目录无需文件 API 挂钩即可直启。

|宿主系统 `CP_ACP`|点阵通道（7,325 双边安全槽）|Win32 原生通道（标题/弹窗）|结论|
|---|---|---|---|
|**简体中文 `936` (GBK)**|7,325 槽为 `CP936` 严格子集（0 缺失、0 碰撞），脚本与建表同用 `936` 完全自洽|按 `GBK` 写入直接正常|**默认零 DLL 100% 闭环**|
|**日文 / LE `932`**|同样自洽（已剔 10 处 CP932 碰撞）|按 `GBK` 写入乱码|勿对默认补丁挂 LE；需双通时走可选代理|
|**繁中 `950` / 韩文 `949`**|存在不重合孔洞，部分槽位缺字|按 `GBK` 写入乱码|按需走可选 `winmm.dll` 代理固定 `CP_ACP → 936`|
|**英文 `1252` / UTF-8 `65001`**|建表恒为 **0 格**，全角正文空白|乱码或失败|按需走可选 `winmm.dll` 代理固定 `CP_ACP → 936`|

# 二、默认零 DLL：全在用字符统一基线重绘 4 条铁律

1. **全量统一重绘**：保持 `allocateBitmapCharset()` 默认 `redrawNative: true`，用同一款 `ws.fontsDirectory/LGBaseFont-Regular.ttf` 将点阵通道全部非 ASCII 在用字符（含原生 CP932 共用字与标点）同步重绘至受影响的 `ff_00..02.bmp` 及 64px 成对图集，严禁只补简体字沿用原日文丸体。
2. **校准字身尺度与 1–2 px 描边留白**：引擎正文 `margin = 0` 并做 3×3 CPU 描边卷积；按典型汉字标定字号，使 32px 格字高约 `28–29 px`（`pad = 1`）、64px 格约 `56–58 px`（`pad = 2`），防描边裁切与字缝粘连。
3. **固定 EM 基线（禁单字 `getbbox` 居中）**：以样字求整库统一 `baseline_y`（`anchor = "ls"`）定位纵坐标，按自然 `getlength(ch)` 居中横坐标，确保中文标点留在自然排印位；仅对极少数越界繁字微缩。
4. **统一 4bpp 线性量化与 RTF 头部修正**：像素一律经 `bruns.mjs` `writeGlyphPixels()` 按 `(v + 8) / 17` 量化；存在 `eula.rtf`（`7002`）时不可只把正文改为 `\uc1 \uN?` 却保留原 `\fcharset128`，须同步将头部 `\ansicpg932`/`\deflangfe1041`/`\fcharset128` 改为 `\ansicpg936`/`\deflangfe2052`/`\fcharset134` 并将 `fonttbl` 日文字体名替换为中文字体防弹窗混排。

# 三、按需可选增强：32 位 `winmm.dll` 代理

仅当用户明确要求兼容 **`ACP = 65001`（UTF-8 Beta）、英文/繁中系统或双区直启**时启用。经 `generic-package` 的 `scripts/proxy-dll.mjs` 生成全量 193 导出转发骨架（`buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: false })`），在 `hooks.c` 中对 `GetModuleHandleA(NULL)` 与 `GetModuleHandleA("libscr.dll")` 同调 `lg_patch_iat()` 挂钩两项即可闭环：

- **`KERNEL32!MultiByteToWideChar` 与 `KERNEL32!WideCharToMultiByte`**：收到 `cp == CP_ACP (0)` 时统一改写为目标代码页（简体中文 `936`）。
- 仅在 2009+ 明确改用等宽 GDI 模式（`:font-0-type 0` + 严格 2:1 等宽中文字体 + 全量译完零日文残留）时，才额外挂钩 `GDI32!CreateFontW` 将 `SHIFTJIS_CHARSET (0x80)` 改为 `GB2312_CHARSET (0x86)`。
- **交付位置严格按部署形态区分**：

|部署形态|代理 `winmm.dll` 放置位置|实际命中 IAT 模块|
|---|---|---|
|**独立单 EXE**|游戏根目录（与主 `.exe` 同级）|`GetModuleHandleA(NULL)`|
|**根目录 DLL**|游戏根目录（与 `libscr.dll` 同级）|`GetModuleHandleA("libscr.dll")`|
|**`launch.exe` + `binary/` DLL**|**`binary\winmm.dll`**（**严禁放根目录**，`launch.exe` 不导入 `WINMM.dll`）|`GetModuleHandleA("libscr.dll")`|

# 四、Bruns 专属实机排障要点

遵循 `generic-package` `references/win32-compat.md` 排障通则，并严守三项专属约束：

1. **严禁删除 `save/bruns-system0.dat`**：该文件是启动必需默认设定档，缺失直接报错退出；清档或重测 `7002` 仅删除 `save/bruns-system.dat`（交付严禁夹带测试生成的 `bruns-system.dat`）。
2. **非 DPI 感知抓图**：主窗（类 `dlkwin`）非 DPI 感知，抓图脚本**不要调用 `SetProcessDPIAware()`**，以 1:1 匹配逻辑尺寸。
3. **后台推进与子进程清理**：过 `7002`（`#32770` 许可窗）向父句柄发 `PostMessageW(dlgHwnd, WM_COMMAND, 1, 0)`；剧情与菜单可用后台 `PostMessageW` 鼠标消息推进；验毕清理全部进程（`binary/` 作品注意一并结束子进程 `bruns.exe`）。
