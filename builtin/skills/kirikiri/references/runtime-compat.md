本文提供吉里吉里（Kirikiri2 / Kirikiri Z）专属跨代免转区编码矩阵、三档免安装私有字体加载与单族名铁律、字体生效三道排雷、补丁挂载拓扑排雷、原生 TJS 探针协议及 TJS2 语法暗雷。通用字体铁律（含 `calibrateTtfFont` 校准原理）、三阶跨代码页原则与排障通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、跨代编码与免转区矩阵

|引擎代际|原脚本常见编码|免转区写回策略|关键排雷依据|
|---|---|---|---|
|**Kirikiri2（32 位）**|`CP932` 无 BOM|运行链上全部参与加载的 `CP932` 脚本（含未改译文者）统一转 `utf16le-bom`（`FF FE`）|未改脚本含 Shift-JIS 尾字节 `0x5C`（`ソ`/`表`/`能`/`構`/`十`），非日区直读会破坏转义或报语法错；`Config.tjs` 留 `CP932` 会错解 `dataName` 与 `chDefaultFace`|
|**Kirikiri Z（32/64 位）**|原生 `utf8` 无 BOM，或 `fefe01`/`tjs2100`/`psb`|按 `detectKirikiriText()` 实测结果**保持原生编码或二进制格式写回**|原生 `utf8` 已跨代码页通用，盲转 `utf16le-bom` 会令补丁翻倍；`fefe01` 在补丁中亦可直接写明文 `utf16le-bom`（须实机核验）|
|**外置 `.txt` / `.html`**|`CP932` 或 `UTF-8`|`.txt` 写 `utf8-bom` + CRLF；`.html` 写 `utf8` 并改 `<meta charset="utf-8">` 与 `lang`|勿留 `<meta charset="x-sjis">` 或丢弃相对资源链接|

# 二、`LGBaseFont-KR.ttf` 私有加载、单族名赋值与三道排雷

导出时经 `generic-package/scripts/font.mjs` 调用 `calibrateTtfFont(srcBuf, { familyName: "LGBaseFontKR" })` 生成交付副本 `LGBaseFont-KR.ttf`（中日韩/拉丁/西里尔沿用默认校准比例；多层音调语种按截图微调；极老构建拒收 `COLR` v1 时传 `stripColr: true`）。

## 1. 三档免安装私有字体加载（按优先级择优命中）

|优先级|命中条件|加载方式|
|---|---|---|
|**档 1：自带字体插件**|`plugin/` 或 `data.xp3` 存在导出 `System.addFont` 的插件（如 `addFont.dll`、`PackinOne.dll`）|在 `Config.tjs` 顶部注入：`var _lgOk = false; try { Plugins.link("<插件名>"); _lgOk = (System.addFont(System.exePath + "LGBaseFont-KR.ttf") > 0); } catch (e) {}`|
|**档 2：最小原生 `.tpm` 插件**|无自带字体插件（Windows 版 Kirikiri Z 的 `Font.faceIsFileName = true` 不会直接打开外部 TTF）|用下方 28 行模板 `lgfont.c` + `lgfont.def` 编译 `plugin64/lgfont.tpm`（64 位）或 `plugin/lgfont.tpm`（32 位），启动自动 `FR_PRIVATE` 注册，**零系统 DLL 代理、零 IAT Hook**；源码固化进 `.generic`|
|**档 3：系统字体安全回退**|交付字体被误删或无法构建 `.tpm`|运行期切回目标语言系统字体|

**字体名赋值铁律（严禁硬拼逗号链）**：

- **私有字体就绪时只写单一族名 `"LGBaseFontKR"`**：商业 KAGEX（`fontalias.tjs`、`PreRenderFontEx`、`textrender.dll`）会把逗号串当单个族名查表导致失败退回 `SimSun`。
- **仅在运行期判定字体缺失或加载失败时切回退字体**：原生 Kirikiri2 / 纯 Kirikiri Z 用本地化名在前的回退链（如简中 **`"微软雅黑,Microsoft YaHei,宋体,SimSun"`**，单写英文名在简中 Windows GDI 会匹配失败）；不解析逗号串的商业构建回退单一本地化中文族名（如 `"微软雅黑"`）。

**档 2 官方原生插件模板 `lgfont.c`**（配套 `lgfont.def` 确保 32/64 位均导出无 `@` 修饰的 `V2Link` / `V2Unlink`）：

```c
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static wchar_t g_path[MAX_PATH * 2];
static int g_ok = 0;
BOOL WINAPI DllMain(HINSTANCE h, DWORD r, LPVOID v) {
    (void)v;
    if (r == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(h);
        wchar_t d[MAX_PATH * 2];
        DWORD n = GetModuleFileNameW(NULL, d, MAX_PATH * 2 - 64);
        if (n > 0 && n < MAX_PATH * 2 - 64) {
            while (n > 0 && d[n - 1] != L'\\' && d[n - 1] != L'/') n--;
            const wchar_t *f = L"LGBaseFont-KR.ttf";
            for (DWORD j = 0; f[j]; j++) d[n++] = f[j];
            d[n] = 0;
            if (AddFontResourceExW(d, FR_PRIVATE, NULL) > 0) {
                for (DWORD i = 0; i <= n; i++) g_path[i] = d[i];
                g_ok = 1;
            }
        }
    } else if (r == DLL_PROCESS_DETACH && g_ok) {
        RemoveFontResourceExW(g_path, FR_PRIVATE, NULL);
        g_ok = 0;
    }
    return TRUE;
}
HRESULT __stdcall V2Link(void *e) { (void)e; return S_OK; }
HRESULT __stdcall V2Unlink(void) { return S_OK; }
```

配套 `lgfont.def`（32 位必需）与编译命令（32 位换 `-target x86-windows-gnu` 输出 `plugin/lgfont.tpm`）：

```text
EXPORTS
V2Link
V2Unlink
```

```text
uv run --with ziglang python -m ziglang cc -target x86_64-windows-gnu -shared -O2 -s lgfont.c lgfont.def -o lgfont.tpm -lgdi32 -lkernel32
```

## 2. 字体生效三道排雷

1. **配置源头清障与移除日文 `.tft` 默认项**：核实生效区跳过注释块，同步覆盖 `.ks`、`Config.tjs`、`MessageLayer.tjs`、`HistoryLayer.tjs`、`ExtHistoryLayer.ks` 及商业 `font/deffontmap.tjs`/`default.tjs`；凡存在 `font/embfontlist.tjs` 且含日文 `.tft`（尤其 `"deffont" => true`），**必须直接移除或替换该条目**。
2. **初始化后与旧存档统一收口（不改原存档）**：
   - 明文 `MainWindow.tjs` 在读取 `scflags.chDefaultFace` 处追加白名单映射：命中原日文/坏字体（如 `"ＭＳ Ｐ明朝"`、`"ＭＳ 明朝"`、`"ＭＳ ゴシック"`、`"MS PMincho"`、`"スキップ"`、`"SimSun"`）时切为新字体，保留玩家自选目标语言字体。
   - `MainWindow.tjs` 为 `TJS2100` 字节码或存在初始化后重置字体的商业构建，在实查执行的明文钩子（如 `addAfterInitCallback`）中**一次性同步更新 `kag.chDefaultFace` 与 `kag.fore.messages`/`kag.back.messages` 全部消息层的 `userFace`、`fontFace`、`font.face`**（缺 `userFace` 同步会被 `resetFont()` 打回原形）。
3. **默认 Regular 与关闭双层加粗**：默认用 `LGBaseFont-Regular.ttf`；将 `Config.tjs`/`HistoryLayer.tjs` 的 `defaultBold`/`fontBold` 置 `false` 防伪粗体发糊，必要时拦截旧 `.kdt` 存档 `MessageLayer.restore(dic)` 恢复的 `defaultBold = true`。

# 三、补丁挂载拓扑排雷

1. **`patch.xp3>` 根目录扁平铁律**：多数 KAG3 / KAGEX 仅注册 `Storages.addAutoPath(exePath + "patch.xp3>")`，必须用 `buildXp3(entries, { flatten: true })` 扁平化为小写纯文件名。
2. **根目录文件被 `data.xp3>` 遮蔽**：位于 `data.xp3` 根目录的脚本（如 `AppConfig.tjs`）仍可能优先命中 `data.xp3>`；经 `Storages.getPlacedPath()` 检出后，在已生效的 `patch.xp3>config.tjs` 末尾显式调用 `Scripts.execStorage(System.exePath + "patch.xp3>appconfig.tjs");` 并按需刷新 `System.title`。

# 四、隔离副本原生 TJS 探针协议与 TJS2 暗雷

1. **按 `Initialize.tjs` 实查选择探针入口**：显式加载散装 `AfterInit2.tjs`/`Override2.tjs` 时用散装文件；否则用最高优先级临时 `patch2.xp3` 注入，测完即删零污染 `patch.xp3`。
2. **启动隔离与双态核验**：`spawnSync(exe, ["-datapath=" + isoSaveDir], { cwd: isoDir, timeout: 15000, windowsHide: true })`（商业版可加 `-debugwin=no -sound=no`；若 `.cf` 固定了 `datapath` 同步改写副本 `.cf`）；存在旧存档时用空存档与旧存档副本各跑一次。
3. **探针核验与防挂死**：
   - 报告用 TJS `Array.save()` 写 UTF-16LE；`Storages.getPlacedPath()` 验全量补丁命中；`new KAGParser()` 静态扫描前先设 `processSpecialTags = false`；商业剧本用 `Plugins.link("psbfile.dll"); new PSBFile().load(name)` 校验；
   - 断言真实消息层 `chDefaultFace`/`userFace`/`fontFace`/`font.face`（含 `resetFont()` 后复核）并用 `getTextWidth()` 实测最宽行；
   - 直接截真实窗口或消息层 24-bit BMP（`kag.lockSnapshot(); kag.snapshotLayer.saveLayerImage(..., "bmp24"); kag.unlockSnapshot();`）送 `ws.emitImage()`；推进剧情切忌在未确认状态用裸 `Timer` 硬调 `kag.process()` 撞 `[trans]`（触发 `beginTransition` 异常），应改在测试副本 `[s]`/`[l]` 停顿点注入跳转或等 `kag.inTransition` 结束；查 `krkr.console.log`（UTF-16LE）确认零异常。
4. **TJS2 三大高频语法暗雷**：
   - **无词法闭包捕获**：局部函数或 `Timer` 回调不可直接访问外层局部变量，须显式传参或挂对象属性用 `incontextof target` + `this.*`；
   - **非空字符串取逻辑非 `!"abc"` 为 `true`**：判空必须写 `typeof s != "String" || s === ""`；
   - **空串 `""` 查字典可能抛类型错误**：动态键查字典前先确保非空。
