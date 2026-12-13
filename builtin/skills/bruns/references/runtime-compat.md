本文提供 Bruns 引擎（2007 VC80 ～ 2012 VC90）的编码管线实证、默认零 DLL 统一基线重绘铁律、可选 32 位 `winmm.dll` 代理规范及实机排障协议，配合主技能 [SKILL.md](../SKILL.md) 执行。

# 引擎编码管线与故障面

经 2007–2012 三代二进制反汇编与本机 Win32 实测，Bruns 引擎存在四项决定性的底层特征：

- **内部全 UTF-16、入口硬编码 `CP_ACP = 0`**：
  - 词法器运行在 UTF-16 上，双引号内不处理 `\` 转义；窗口与弹窗全用 `W` 系 Win32 API。
  - 但 `FromSJIS_raw`、`ToSJIS_raw` 与点阵建表循环全部硬编码 `MultiByteToWideChar(CP_ACP = 0, ...)`。
- **点阵建表跳过 `0xA0..0xDF`**：
  - 启动时仅遍历 `0x8140..0x8FFF`（`ff_00`）、`0x9000..0x9FFF`（`ff_01`）、`0xE000..0xEFFF`（`ff_02`）与 ASCII `0x20..0x80`（`ff_03`），填入 64K `wchar_t` 指针表。
  - 首字节 `0xA0..0xDF` 被完全跳过，原生 GB2312 一级汉字（`0xB0A1..0xD7F9`）全部落入点阵盲区。
- **两代字体后端差异**：
  - 2007 代（VC80）完全无 GDI 绘字后端。
  - 2009–2012 代（VC90）虽内置 GDI 模式（`:font-0-type 0`），但 `CreateFontW` 硬编码 `SHIFTJIS_CHARSET (0x80)`，且不调 `GetTextExtentPoint32W`（硬按 `half_cnt * height / 2` 算缓冲宽）。
- **路径基本 Wide 化**：
  - 2009/2012（含 `launch.exe`）100% 使用 Wide 文件 API；2007 仅 `umut.dll` 走纯 ASCII 相对路径 `CreateFileA`。
  - **含简体中文的游戏目录无需文件 API 挂钩即可直启。**

各宿主系统代码页下的实测表现如下：

|宿主系统 `CP_ACP`|点阵通道（7,325 双边安全槽）|Win32 原生通道（标题/弹窗）|结论|
|---|---|---|---|
|**简体中文 `936` (GBK)**|7,325 槽为 `CP936` 严格子集（0 缺失、0 碰撞），脚本与点阵建表同用 `936` 完全自洽|按 `GBK` 写入直接正常显示|**默认零 DLL 100% 闭环**|
|**日文 / LE `932`**|同样 100% 自洽（已剔 10 处 CP932 碰撞）|按 `GBK` 写入会乱码|勿对默认补丁挂 LE；需双通时走可选 `winmm.dll` 代理|
|**繁中 `950` / 韩文 `949`**|存在不重合孔洞，部分槽位缺字|按 `GBK` 写入乱码|走可选 `winmm.dll` 代理固定 `CP_ACP → 936`|
|**英文 `1252` / UTF-8 `65001`**|建表结果恒为 **0 格**，全角正文空白|乱码或失败|走可选 `winmm.dll` 代理固定 `CP_ACP → 936`|

# 默认主路线：编码分流 + 全在用字符统一基线重绘

**默认不附带代理 DLL、不修改 EXE/DLL**，全世代统一按三项硬约束执行：

## 1. 严格分离双通道与 `eula.rtf` 字符集

- **点阵通道与 Win32 原生通道彻底隔离**：具体归属以 [SKILL.md](../SKILL.md)「A3 脚本与 `*.cfg` 双通道分流」为准；点阵通道走 `allocateBitmapCharset()`，原生通道走 `encodeGbk()`（或目标系统代码页），严禁混用。
- **`eula.rtf`（`7002` `RichEdit20W` 弹窗）防止字体混排**：仅把日文改写为 `\uc1 \uN?` 但保留原 `\fcharset128`（Shift_JIS）会导致 RichEdit 把 CP932 共用字用日文黑体渲染、简体字回退细宋体。写回必须同步将头部 `\ansicpg932` / `\deflangfe1041` / `\fcharset128` 改为 `\ansicpg936` / `\deflangfe2052` / `\fcharset134`，并将 `fonttbl` 中的日文字体名替换为通用中文字体（如 `SimSun` 或 `SimHei`）。

## 2. 禁止在 2009+ 裸切 `:font-0-type 0`（GDI 模式）

实机对照证实，不挂钩 `CreateFontW` 仅改配置切 `:font-0-type 0` 会触发两处硬伤：

- `SHIFTJIS_CHARSET (0x80)` 令 Windows 拒绝匹配纯中文字体，退回日文 `MS Gothic` + Font Linking `SimSun`，在同句内制造比旧点阵更严重的粗黑/细宋混排；
- 全部未译残留日文立刻变成 GBK 乱码。

## 3. 全在用字符统一基线重绘 4 条铁律

彻底根治「同句内原生共用字与新补简体字大小/风格割裂」：

1. **全量统一重绘**：保持 `allocateBitmapCharset()` 默认 `redrawNative: true`，将点阵通道全部非 ASCII 在用字符（含原生 CP932 共用字与标点，单作通常 800–1,600 字）用同一款中文字体同步重绘至受影响的 `ff_00..02.bmp` 及其 64px 对（`ff_03[l]` 半角默认可保留，风格明显失配时按同基线重绘）；严禁只补简体字而沿用原日文丸体。
2. **校准字身尺度与 1–2 px 描边留白**：引擎正文渲染 `margin = 0`，并在段纹理上执行 3×3 CPU 描边卷积与 D3D9 线性缩放。按典型汉字（如 `国画律友妈别`）标定字号，使 32px 格内字高约 `28–29 px`（`pad = 1`）、64px 格内约 `56–58 px`（`pad = 2`），既不缩水发小，又防外侧 1 px 描边裁切与同行字缝粘连。
3. **固定 EM 基线（禁单字 `getbbox` 居中）**：以样字垂直范围求出整库统一的 `baseline_y`（`anchor = "ls"`）定位纵坐标，按自然 `getlength(ch)` advance 居中横坐标，保证中文标点（`，。！？「」……——“”`）留在自然排印位；仅对极少数越界繁字做最小平移或等比微缩。
4. **统一 4bpp 线性量化**：全部像素一律经 `bruns.mjs` 的 `writeGlyphPixels()` 按 `(v + 8) / 17` 量化写入，严禁混用截断除或移位量化。

# 可选增强路线：32 位 `winmm.dll` 代理

仅当明确需要兼容 **UTF-8 Beta（`ACP = 65001`）、英文/繁中系统，或同时兼容 LE 日区与简中直启**时启用。

## 1. 三种部署形态的落盘与 IAT 命中规则

全部 2007–2012 Bruns 构建均静态导入 32 位 `WINMM.dll`。同一份 C 源码同时扫描 `GetModuleHandleA(NULL)` 与 `GetModuleHandleA("libscr.dll")` 的 IAT 即可通吃三态，但交付位置必须严格区分：

|部署形态|代理 `winmm.dll` 放置位置|实际命中 IAT 模块|说明|
|---|---|---|---|
|**独立单 EXE**|游戏根目录（与主 `.exe` 同级）|`GetModuleHandleA(NULL)`|无 `libscr.dll`，引擎代码静态编入主 EXE|
|**根目录 DLL**|游戏根目录（与 `libscr.dll` 同级）|`GetModuleHandleA("libscr.dll")`|主 `.exe` 为薄壳，目标 API 在 `libscr.dll`|
|**`launch.exe` + `binary/` DLL**|**`binary\winmm.dll`**（与 `binary\bruns.exe`、`libscr.dll` 同级）|`GetModuleHandleA("libscr.dll")`|**严禁放游戏根目录**：`launch.exe` 不导入 `WINMM.dll` 且以 `binary\` 为工作目录拉起 `bruns.exe`，放根目录不会加载|

## 2. 全量 193 导出转发、最小挂钩与构建边界

- **全量转发**：解析本机 32 位 `C:\Windows\SysWOW64\winmm.dll` 完整导出表（全部 193 项，含 1 项 `NONAME` 序号导出），在 `DllMain(DLL_PROCESS_ATTACH)` 中经 `GetSystemDirectoryA` + `LoadLibraryA` 加载真系统库，并用 x86 `naked` 跳板与 `.def` 全量转发，确保音频零异常。
- **最小挂钩集（按地址扫描 `FirstThunk`）**：
  - `KERNEL32!MultiByteToWideChar` 与 `KERNEL32!WideCharToMultiByte`：收到 `cp == CP_ACP (0)` 时统一改写为目标代码页（简体中文 `936`）。点阵路线配合此项即可覆盖 `ACP = 65001` / `1252` / `932` 的正文、标题与弹窗。
  - 仅在 2009+ 明确改用等宽 GDI 模式（`:font-0-type 0` + 严格 2:1 等宽中文字体 + 全量译完零日文残留）时，才额外挂钩 `GDI32!CreateFontW` 将 `SHIFTJIS_CHARSET (0x80)` 改为 `GB2312_CHARSET (0x86)`。
- **编译与固化**：
  - 编译命令：`uv run --with ziglang python -m ziglang cc -target x86-windows-gnu -shared -O2 -s winmm.c winmm.def -o winmm.dll -lgdi32 -luser32 -lkernel32`
  - 交付前移除调试探针，并将精简 `winmm.c` 与 `.def` 固化进 `.generic` 包。
- **已验证边界**：三种部署形态的 IAT 挂钩与简中直启均已实机验证；整机切换 `ACP = 65001` 或原生非简中 OS 依赖本机 `MultiByteToWideChar` 矩阵推导，未做整机重启实测，交付时按实说明。

# 独立副本实机排障与抓图协议

1. **严禁删除 `save/bruns-system0.dat`**：
   - 该文件是引擎启动必需的默认系统设定档，缺失会直接弹出 `規定のシステム設定ファイルの読み込みに失敗しました` 退出。
   - 清档开新档或重测 `7002` 许可弹窗时，**仅删除 `save/bruns-system.dat`**；正式交付目录不得夹带测试生成的 `bruns-system.dat`。
2. **后台无打扰抓图与非 DPI 感知对齐**：
   - Bruns 游戏窗口（类名 `dlkwin`）为非 DPI 感知，抓图脚本**不要调用 `SetProcessDPIAware()`**，以 1:1 匹配窗口逻辑尺寸。
   - 以 `SW_SHOWNOACTIVATE` 启动并将主窗置于底序（`HWND_BOTTOM`），用 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 即可稳定拍清 D3D9 画面且不抢焦点。
3. **后台推进与弹窗核验**：
   - 过 `7002`（`#32770` 许可协议窗）可向父句柄发 `PostMessageW(dlgHwnd, WM_COMMAND, 1, 0)`。
   - 标题菜单与剧情推进支持后台 `PostMessageW(WM_MOUSEMOVE / WM_LBUTTONDOWN / WM_LBUTTONUP)` 逻辑坐标点击；遇确认窗（`2081`/`7000`）同步枚举 `#32770` 子控件 `Static` 文本并截屏核验，验毕彻底终止测试进程（`binary/` 作品注意一并清理子进程 `bruns.exe`）。
