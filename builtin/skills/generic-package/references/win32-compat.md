本文汇总老式 Windows 游戏引擎（以 `CP932` / ANSI 引擎为主）在字体、跨代码页编码、32 位系统代理 DLL 与实机排障上的共用约束与共享原语。仅由涉及传统 Windows 兼容问题的引擎技能按需加载，不适用于现代跨平台原生 Unicode 格式。

# 一、应用内置字体默认铁律

所有支持外部字体、私有字体或离线位图字库的引擎，**默认统一采用宿主 `ws.fontsDirectory` 下的只读 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf`** 作为常规显示字体，实现免用户安装系统字体与全语种零缺字：

- **禁止随包拷贝源字体**：绝不把 21 MB 的 `LGBaseFont-*.ttf` 塞进 `.generic` 包；写回脚本在导出阶段从只读 `ws.fontsDirectory` 读取。
- **零增重复用例外**：游戏原包已内置 100% 覆盖目标语言且字形风格一致的 Pan-CJK 字体时，优先复用同包字体。
- **垂直度量校准**：`LGBaseFont` 原始行高比约 `1.48×UPM`（`winAscent = 2376`、`winDescent = 655` @ `UPM = 2048`），在老式日文 GDI / 紧凑行高引擎（Kirikiri、RealLive、YU-RIS、LiveMaker）中直接渲染会导致汉字下沉「剃脚」或顶格「剃头」。此类引擎须经 `scripts/font.mjs` 的 `calibrateTtfFont()` 现场生成独立族名副本（默认 `ascentRatio: 0.86`、`descentRatio: 0.14`、`lineGap: 0`，避开系统同名字体冲突）并调用 `verifyCalibratedTtf(..., { requiredChars })` 校验 0 缺字。
- **动态输入禁激进子集化**：游戏含玩家自由改名或文本输入框时，严禁仅按剧情已用字符做激进子集化，保持完整校准字体交付。

# 二、跨代码页三阶决策树

处理老式非 Unicode（如 `CP932`）引擎时，严格按以下自上而下唯一优先级选定默认方案：

|阶次|适用条件|默认路线|交付特征|
|---|---|---|---|
|**第一阶：原生升 Unicode**|引擎原生支持 `UTF-8` 或 `UTF-16LE`（如 Artemis、Kirikiri）|全量脚本升级 Unicode + `LGBaseFont`（必要时校准并私有加载）|**零代理 DLL**、免转区直启|
|**第二阶：离线位图字库 + 双通道**|正文走自绘位图图集/格位页，不依赖 OS GDI（如 Bruns、Escude、Selene SFF）|安全伪 `CP932` 槽位 + `LGBaseFont` 离线重绘字库；Win32 标题与弹窗按目标系统 `ACP`（如简中 `GBK`）分流|**默认零代理 DLL**，面向目标代码页 Windows（如简中 `ACP = 936`）免转区直启；仅用户明确要求跨 `ACP = 65001` 或异语系时按需叠加最小代理|
|**第三阶：SJIS 隧道 + 32 位代理 DLL**|32 位 ANSI 引擎，正文走 Windows GDI 绘字或存在系统区域/时区/语言硬锁（如 RealLive、YU-RIS、LiveMaker）|32 位系统代理 DLL（`version.dll` 优先、`winmm.dll` 其次）+ `lg_proxy_core.h` 私有加载校准 `LGBaseFont` + 统一桥接 GDI/窗口/路径|**0 字节改主程序**、免转区、免装字体、直接双击原 `.exe` 运行|

三条全局禁区与止损边界：

- **禁止将 `<activeCodePage>ja-JP</activeCodePage>` 外置清单作为跨代码页交付方案**：仅 Windows 11 生效、易被主程序内嵌 `RT_MANIFEST` 遮蔽、无法解决中文系统 `EnumFont*A` 缺字与标题编码分裂，也绕不过时区或 `VerQueryValueA` 检查。
- **禁止盲目挂日语转区（LE / LR）**：针对已做免转区或双通道处理的补丁，挂 LE/LR 会引发标题双重转码乱码或时区字符串（`?京?准??`）拦截。
- **无 DLL 定制 `cmap` 字体仅作止损边界**：仅当用户明确拒用任何代理 DLL 时说明其固有局限（无法绕过区域/时区硬锁、需手动装字、原生标题/输入框受限），不作为默认路线展开。

# 三、共享原语模块与 `.generic` 自包含拷贝

本目录提供 3 个零外部依赖的确定性 ESM 原语模块，按各引擎实际需要通过 `ws.skillPath("generic-package", "scripts/<模块>")` 拷入 `work/pkg/`，与写回脚本同目录封装进 `.generic` 以确保换机离线可恢复：

|模块|核心导出|适用引擎与职责|
|---|---|---|
|[scripts/encoding.mjs](../scripts/encoding.mjs)|`isSjisLeadByte`、`decodeCp932`、`encodeCp932`、`decodeGbk`、`encodeGbk`、`createSjisTunnel`|严格 `CP932`/`GBK` 编解码（遇表外字立即抛错）；通用 SJIS 隧道（原生 CP932 直出、`0xF0..0xF7` 优先静态槽、`0xF8..0xF9` 预留动态槽、避 `0x5C`/`0x7F`，导出标准 C 表头供 `lg_proxy_core.h` 消费）|
|[scripts/font.mjs](../scripts/font.mjs)|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|接受文件路径或 `Buffer` 输入，从只读 `LGBaseFont` 现场生成独立族名与垂直度量校准副本，并独立校验全表/整文件校验和、三组度量、`stripColr` 与 `cmap` 0 缺字|
|[scripts/proxy-dll.mjs](../scripts/proxy-dll.mjs)|`parsePeExports`、`buildProxyScaffold`、`ZIG_CC_X86_BASE_ARGS`|确定性解析本机 32 位 `SysWOW64\winmm.dll`（193 导出含 `#2 NONAME`）或 `version.dll`（17 导出）；`parsePeExports` 返回 `{ dllName, baseOrdinal, entries }`，`buildProxyScaffold` 返回 `{ def, forwarderC, coreH, exportCount }`（含全量转发 `.def`、跳板 `.c` 与 `lg_proxy_core.h`）|

# 四、32 位代理 DLL 标准构建与交付规范

1. **严禁裁剪导出表或手写跳板**：同进程第三方驱动、解码器或子 DLL 会调用冷门或 `NONAME` 导出，一律由 `buildProxyScaffold({ dllName, enableTunnel })` 自动生成全量转发 `.def` 与跳板 `.c`。
2. **复用 `lg_proxy_core.h` 六项核心能力**：
   - `lg_patch_iat(mod, dllName, funcName, hookFn, &origFn)`：同时兼容按名 INT 与无 INT（`OriginalFirstThunk == 0`，如 Delphi PE），遍历全部重复 DLL 描述符绝不提前 `break`；
   - `lg_hotpatch_api(dllName, funcName, hookFn, &origFn)`：标准 Win32 `/hotpatch`（自动跟随 `FF 25`/`E9` 转发桩并校验 `8B FF` + 前 5B `90/CC`），兼容运行时动态解析 IAT 的单文件虚拟封装 PE；
   - `lg_hook_api(dllName, funcName, hookFn, &origFn)`：优先 `lg_hotpatch_api()`，系统 DLL 无 `/hotpatch` 填充时自动回退主模块 `lg_patch_iat()`，推荐常规与虚拟封装分支统一使用；
   - `lg_load_private_font(L"LGBaseFont-XX.ttf")` / `lg_unload_private_font()`：`InitOnceExecuteOnce` + `AddFontResourceExW(..., FR_PRIVATE, NULL)`，免安装加载并随进程卸载；
   - `lg_set_ansi_window_title_w(hwnd, wtitle)`：直调 `DefWindowProcW(hwnd, WM_SETTEXT, ...)`，严禁把 `CreateWindowExA` 改成 `CreateWindowExW`，也严禁对 ANSI 顶层窗调 `SetWindowTextW`（防 `user32` `W → ACP → A` 有损转码）；
   - 启用隧道时，须在 `#include "lg_proxy_core.h"` **之前** `#include` 由 `encoding.mjs` 导出的静态表头；通过 `lg_tunnel_init()` / `lg_tunnel_destroy()` 管理生命周期，用 `lg_tunnel_decode_char()`、`lg_tunnel_decode_to_wide()`、`lg_tunnel_encode_from_wide()` 自动衔接静态表并管理 `0xF8..0xF9` 临界区动态槽。
3. **零环境污染编译**（各引擎只需另写一份精简 `hooks.c` 或由引擎原语生成，实现 `lg_proxy_on_attach()` / `lg_proxy_on_detach()`）：

```js
import { uv } from "@lg/uv"; // 命名导出，勿使用 import * as uv

await uv.run([
  ...ZIG_CC_X86_BASE_ARGS, // 已按平台内置 -Wl,--out-implib,NUL|/dev/null，不产生多余 .lib 副产物
  "forwarder.c", "hooks.c", "proxy.def",
  "-o", "<winmm|version>.dll",
  "-lgdi32", "-luser32", "-lkernel32", // 使用 VerQueryValueA 时追加 "-lversion"
]);
```
（等价命令行：`uv run --with ziglang python -m ziglang cc -target x86-windows-gnu -shared -O2 -s -Wl,--out-implib,NUL ...`，类 Unix 将 `NUL` 换为 `/dev/null`；编后用 `parsePeExports(outDll).entries.length` 核对导出数与 `scaffold.exportCount` 一致。）

4. **源码固化与交付清洁**：将精简 `hooks.c`（或生成逻辑）固化进 `.generic` 包，交付前关闭所有文件调试日志并移除测试钩子。

# 五、独立副本实机排障与无打扰抓图通则

1. **严格隔离、联接拆除红线与原版对照**：所有启动验证均在 `work/` 独立副本目录运行，先清除下载文件的 `Zone.Identifier` 标记，绝不修改用户原目录与真实存档；若通过 Windows 目录联接（junction）复用原目录的大体积媒体子目录，**清场前必须先逐个 `fs.unlinkSync` / `fs.rmdirSync` 解除全部联接点，严禁直接对含联接的父目录调用 `fs.rmSync(..., { recursive: true })`**（防穿透清空用户原目录）。遇启动报错、黑屏或卡死时，先同环境运行未修改原版对照以区分写回缺陷与系统环境问题。
2. **无打扰后台抓图与标题读取编码**：常规 D3D9 / GDI 窗口以 `SW_SHOWNOACTIVATE` 启动并将主窗置于底序（`HWND_BOTTOM`），用 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 截屏，避免使用 `BitBlt` 拍到前景遮挡窗口；用 PowerShell 读取窗口标题（`GetWindowTextW` / `MainWindowTitle`）前须先执行 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`，防止默认 OEM 控制台编码将正常多语标题截成假乱码；遇少数 D3D9 后台拍出黑屏时按对应引擎排障协议处理（如软件渲染或短暂前台验证）。
3. **清档复验与零残留交付**：改动字体、编码或排版后，清空隔离副本测试存档开新档验证（涉及旧档兼容的引擎同步用旧存档副本做双态核验）；实机发现的问题须经 `files.replaces` 回包固化后再脱离 `work/` 重建交付，交付目录严禁夹带测试存档、探针脚本、`.log` 或临时截图。
