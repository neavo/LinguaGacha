本文提供 SRPG Studio 专属容器代际细节、失步降级定位、字体加载底层机制与 32 位 `winmm.dll` 代理模板、插件按名审计及实机排障细则。应用字体默认铁律、代理脚手架通则与无打扰后台抓图清档规范见 `generic-package` 的 `references/win32-compat.md`。

# 一、容器代际与失步降级

## 1. 全代际 `data.dts` 与 `.dat` 协议速查

|形态|`inspectDts().format`|文件头与加密事实|处理方式|
|---|---|---|---|
|`SDTS` 未加密（如 `v1112`）|`sdts-plain`|`v < 1140` 头长 **164 B**（35 段，无 Video 段）；`v >= 1140` 头长 **168 B**（36 段）；脚本与项目段均明文|`srpg.mjs` 段级读写 + `SRPG_Unpacker.exe` 仅跑 `project.dat -c/-a`|
|`SDTS` RC4 旧密钥（`v < 1301`）|`sdts-rc4-old`|`ScriptSection` 明文 UTF-16LE；`ProjectSection` 用 RC4，密钥 `MD5(UTF16LE("keyset")[:6])`|同上|
|`SDTS` RC4 新密钥（`v >= 1301`）|`sdts-rc4-new`|`ScriptSection` 明文 UTF-16LE；`ProjectSection` 用 RC4，密钥 `MD5(UTF16LE("_dynamic")[:8])`|同上；版本高于 `1322` 时先用代表样本验证 `-c/-a` 往返|
|无 `SDTS` 旧版（如 `1.048`、`1.074`）|`legacy-rc2`|整包 RC2-CBC（零 IV、128 位有效密钥 `MD5(UTF16LE("_dummy")[:6])`、PKCS7），部分构建前 16 字节带 XOR；解密后头长 **172 B**（`0xAC`），`projectRel` 在 `@8`，`scriptRel` 在 `@168`|全程由 `srpg.mjs` 原生加解密与局部槽替换|
|`language.dat` / `localization.dat`|独立 `.dat`|固定前 16 字节 XOR `(0x58C19454, 0x1B924CF4, 0x3A9EE0AD, 0x92C9D149)` + 同款 RC2-CBC|`inspectLocalizationDat()` / `readLanguageDat()` / `writeLanguageDat()`|

## 2. `SRPG_Unpacker.exe` 失步降级规程

- **超前或旧版失步排查**：运行 `-c` 附带 `--log-mem-data`，查看 `SRPG_MemDataLog.txt` 末尾记录，定位最后一个正常文本与失步结构体（例如 `1.048` 的 `UNITCONDITIONDATA` 字段数差异）。
- **验证器与写回器分离**：修补编译的解析器仅用于定位字段偏移与验证最终 `project.dat` 可读至 EOF；**禁止用它对失步/旧版 `project.dat` 执行 `-a` 整包重序列化**（往往连原文都无法逐字节一致）。
- **局部槽替换**：对失步或旧版 `project.dat`，用 `scanProjectUtf16Slots()` 筛出玩家可见文本槽与字体槽，写回时用 `patchProjectUtf16Slots()` 按验证过的精确偏移原地替换，再由 `writeDts()` 同步更新容器头偏移。

# 二、字体加载机制、误区与 32 位 `winmm.dll` 代理模板

## 1. 实证结论与三大误区

全代际（实测跨 `v1074`～`v1324`）SRPG Studio 主程序均为 **32 位 x86 PE**，全部静态导入 `winmm.dll`，并同时具备 Direct2D/DirectWrite（`DWriteCreateFactory`、`CDirect2DFontManager`）与 GDI `CreateFontW` 回退。已实机证实以下三条硬坑：

1. **`AddFontResourceExW(..., FR_PRIVATE, NULL)` 不可见**：SRPG Studio 的 DirectWrite 渲染路径看不见 GDI 私有标志 `FR_PRIVATE`，直接使用 `lg_load_private_font()` 会在游戏内回退为系统黑体。
2. **仅塞入 `data.dts` `FontSection` 或散放 `Fonts/` 不可靠**：`SRPG_Unpacker` 对 `INSTALLEDFONTDATA` 无写回能力，仅把 TTF 塞进 `FontSection` 并改 `fonts.json` 在无系统同名字体环境下会回退系统字体，且令数百 MB 主包再暴涨 21 MB；直接放 `Fonts/` 目录对旧版（如 `v1074`）同样无效。
3. **本机预装 `LGBaseFont` 假阳性陷阱**：开发与测试机常已系统安装同名 `LGBaseFont`，直接将 `fontName` 设为 `LGBaseFont` 必然触发假阳性验收通过。**必须通过 `font.mjs` 改出独立族名 `LGBaseFontSRPG`（同时校准 `0.86 / 0.14` 压平 `1.48×UPM` 行高防按钮文字偏沉）**，再做无代理阴性对照 vs 有代理阳性对照。

## 2. 跨全代际 32 位 `winmm.dll` 薄代理构建

用 `generic-package` 的 `scripts/proxy-dll.mjs` 生成全量转发骨架（`buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: false })`），将以下精简 `hooks.c` 固化进 `.generic` 包，用 `uv.run([...ZIG_CC_X86_BASE_ARGS, "forwarder.c", "hooks.c", "proxy.def", "-o", "winmm.dll", "-lgdi32", "-luser32", "-lkernel32"])` 编译：

```c
#include "lg_proxy_core.h"

static wchar_t g_srpg_font_path[MAX_PATH * 2];
static int g_srpg_font_loaded = 0;

void lg_proxy_on_attach(void) {
  wchar_t dir[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(NULL, dir, MAX_PATH * 2 - 96);
  if (n == 0 || n >= MAX_PATH * 2 - 96) return;
  while (n > 0 && dir[n - 1] != L'\\' && dir[n - 1] != L'/') n--;
  const wchar_t *leaf = L"LGBaseFont-SRPG.ttf";
  for (DWORD i = 0; leaf[i] && n < MAX_PATH * 2 - 2; i++) dir[n++] = leaf[i];
  dir[n] = 0;
  if (AddFontResourceW(dir) > 0) {
    for (DWORD i = 0; i <= n; i++) g_srpg_font_path[i] = dir[i];
    g_srpg_font_loaded = 1;
    // 关键：非阻塞广播 WM_FONTCHANGE，促使 DirectWrite / FontCache 立刻刷新系统字体集合
    SendNotifyMessageW(HWND_BROADCAST, WM_FONTCHANGE, 0, 0);
  }
}

void lg_proxy_on_detach(void) {
  if (g_srpg_font_loaded && g_srpg_font_path[0]) {
    RemoveFontResourceW(g_srpg_font_path);
    SendNotifyMessageW(HWND_BROADCAST, WM_FONTCHANGE, 0, 0);
    g_srpg_font_loaded = 0;
  }
}
```

- **正常退出解锁约束**：`AddFontResourceW` 在进程正常退出（`DLL_PROCESS_DETACH`）时自动卸载并释放文件锁；自动化实机验收务必向游戏窗口发送 `WM_CLOSE` 正常退出，不要直接 `TerminateProcess`（若超时强杀，在脚本 `finally` 中对测试字体路径补调 `RemoveFontResourceW` 清理会话残留）。
- **无 DLL 止损边界**：仅当用户明确拒用代理 DLL 时，省略 `winmm.dll`，仅随补丁附带校准后的 `LGBaseFont-SRPG.ttf`，并在交付说明中明示须先双击安装字体。

# 三、脚本写回与插件按名审计

1. **按名引用排查**：提取前在 `readDtsWorkPayload().scripts` 与 `customParameters` 中搜索 `getName()` 及数据库名称比较（注意 `scripts[].name` 使用反斜杠且不带 `Script\`/`Plugin\` 顶层前缀）：
   - 仅用于内部查找的名称（如转职分组名 `ClassChangeGroupName` 对应的 `classesgroups.json`）保持原值；
   - 既向玩家显示又被插件按名查找的名称（如转职自动换装查找的武器名），正常翻译并断言译名集合无碰撞，在插件查找函数入口注入 `{原名: 译名}` 映射表，避免逐处硬改数据库 `customParameters`。
2. **滚动职员表与漏槽写回**：工具 `-c` 漏导出的滚动职员表优先在 `eventcommand\eventcommand-messagescroll.js` 的 `root.getConfigInfo().getStaffRollString()` 消费点替换为译文字面量；其余未通过脚本消费的 `project.dat` 漏槽在 `-a` 完成后经 `patchProjectUtf16Slots()` 按出现顺序二次定位写回。
3. **脚本多点替换顺序**：同一脚本文件若经多轮扫描补提（如末尾追加英文菜单项），条目的字符偏移可能非单调；写回前必须对同文件改动按 `start` 严格降序排序后再切片，写回后全量用 `new vm.Script(code, { filename })` 验证语法（`writeDts()` 内部统一按 UTF-16LE 重编脚本段）。

# 四、隔离副本实机验收要点

遵循 `generic-package` `references/win32-compat.md` 的隔离副本与后台无打扰抓图通则，补充 SRPG Studio 专属要点：

- **后台稳定抓图**：自动化截屏优先使用 Python `ctypes` + `PrintWindow(hwnd, hdc, 2)`，避免在无交互子进程中用 `powershell.exe` + `.NET System.Drawing` 挂起超时；按 `WM_CLOSE` 收尾并核实字体文件解锁。
- **长片头与演示画面**：部分作品启动后有较长片头动画（可达 20～30 秒），等待至主菜单或演示战斗画面再截屏，或发送 Enter / Space 推进；无法进入的后续章节与流程在交付说明中如实标注未验证范围。
- **战斗小字抽检**：除主菜单按钮外，尽量抽查战斗说明、道具/技能栏等小字号槽位（14～18 px），若发现偏上或偏下，按需微调 `calibrateTtfFont()` 的 `ascentRatio` / `descentRatio` 后回包固化复验。
