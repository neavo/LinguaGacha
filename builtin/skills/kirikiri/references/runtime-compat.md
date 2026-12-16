本文补充吉里吉里（Kirikiri2 / Kirikiri Z）跨代免转区编码、`LGBaseFont` 度量校准与免安装加载、字体生效三道排雷、补丁挂载拓扑排雷、隔离副本原生探针与截屏协议及 TJS2 语法暗雷，配合主技能 [SKILL.md](../SKILL.md) 执行。

# 跨代编码与免转区矩阵

|引擎代际|原脚本常见编码|免转区写回策略|关键排雷依据|
|---|---|---|---|
|**Kirikiri2（32 位）**|`CP932`（Shift-JIS）无 BOM|运行链上全部参与加载的 `CP932` 脚本（含未改译文者）统一转为 `utf16le-bom`（`FF FE`）|未改脚本常含 Shift-JIS 尾字节 `0x5C`（`ソ`/`表`/`能`/`構`/`十`），非日区直读会破坏转义或报语法错；`Config.tjs` 保持 `CP932` 会把 `dataName` 与 `chDefaultFace` 错解为乱码存档名与坏字体名|
|**Kirikiri Z（32/64 位）**|原生 `utf8` 无 BOM，或 `fefe01` / `tjs2100` / `psb`|按 `detectKirikiriText()` 实测结果**保持原生编码或二进制格式写回**|原生 `utf8` 无 BOM 已跨代码页通用，盲转 `utf16le-bom` 会令补丁体积翻倍；`fefe01` 文本也可在补丁中直接写明文 `utf16le-bom`（须实机核验）|
|**外置 `.txt` / `.html`**|`CP932` 或 `UTF-8`|`.txt` 写 `utf8-bom` + CRLF；`.html` 写 `utf8` 并同步改写 `<meta charset="utf-8">` 与 `lang`|切勿保留 `<meta charset="x-sjis">` 或丢弃本地相对图片与样式链接|

# `LGBaseFont` 校准、加载与生效排雷

## 1. 垂直度量校准与独立族名

- **剃脚根因**：`ws.fontsDirectory` 中的 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf` 覆盖多语种与 Emoji，垂直度量高达 `winAscent = 2376`、`winDescent = 655`（`UPM = 2048`，行高比 `1.48×UPM`）；而吉里吉里默认按 `MS Gothic`（`0.859 / 0.141`）布局。未校准原件在 Kirikiri2 与 Kirikiri Z 下均会使汉字下沉约 30%，在紧凑行图层（`MessageLayer`、`EditLayer`）中截底「剃脚」。
- **校准方案**：导出时从只读源字体调用 `calibrateTtfFont(srcBuf, { familyName: "LGBaseFontKR", ascentRatio: 0.86, descentRatio: 0.14 })` 输出交付副本 `LGBaseFont-KR.ttf`：
  - **零脚本侵入**：无需魔改 `drawText` 偏移，正文、输入框、历史记录、弹窗与注音自动居中零剃脚。
  - **独立族名隔离**：改写 `name` 表为 `LGBaseFontKR`，避开宿主或玩家系统已装原版 `LGBaseFont` 的同名冲突与删文件测试假阳性。
  - **特殊语种与老构建边界**：中日韩、拉丁、西里尔沿用默认 `0.86 / 0.14`；阿拉伯语、泰语、藏文、越南语多层音调按需调大比例并以实机截图为准；极老构建若拒收 `COLR` v1 表，传 `stripColr: true` 剥离 `COLR`/`CPAL`（保留 `vhea`/`vmtx`）。

## 2. 免安装私有字体加载与字体名赋值

按游戏已有插件与架构从上到下择优命中，**全部无需用户向 Windows 安装字体**：

|优先级|命中条件|加载方式|
|---|---|---|
|**档 1：自带字体插件**|`plugin/` 或 `data.xp3` 内存在导出 `System.addFont` 的插件（Kirikiri2 常见 `addFont.dll`，商业 Kirikiri Z 常见 `PackinOne.dll`）|在 `Config.tjs` 顶部注入：`var _lgOk = false; try { Plugins.link("<插件名>"); _lgOk = (System.addFont(System.exePath + "LGBaseFont-KR.ttf") > 0); } catch (e) {}`|
|**档 2：最小原生 `.tpm` 插件**|无自带字体插件（实测 Windows 版 Kirikiri Z 的 `Font.faceIsFileName = true` 不会直接打开外部 TTF）|用下方模板 `lgfont.c` + `lgfont.def` 编译 `plugin64/lgfont.tpm`（64 位）或 `plugin/lgfont.tpm`（32 位），启动即自动注册私有字体，**零系统 DLL 代理、零 IAT Hook**；将源码与 `.def` 固化进 `.generic`|
|**档 3：系统字体安全回退**|交付字体被误删，或环境受限无法构建 `.tpm`|不注册私有字体，运行期切回目标语言系统字体|

**字体名赋值铁律（加载与回退分离，严禁硬拼逗号链）**：

- **私有字体就绪时只写单一族名 `"LGBaseFontKR"`**：严禁无条件写成 `"LGBaseFontKR,微软雅黑,..."`。商业 KAGEX（`fontalias.tjs`、`PreRenderFontEx`、`textrender.dll`）会把逗号串当单个字体名或别名键查表，导致查找失败退回 `SimSun` 引发阴阳字。
- **仅在运行期判定字体缺失或加载失败时切回退字体**：
  - 原生 Kirikiri2 / 纯 Kirikiri Z 使用本地化名在前的回退链（如简体中文用 **`"微软雅黑,Microsoft YaHei,宋体,SimSun"`**；简体中文 Windows 下 Kirikiri2 GDI 单写英文名 `"SimSun"` / `"Microsoft YaHei"` 会匹配失败，退回 `ＭＳ ゴシック` + Font Linking 导致阴阳字混排）；
  - 若商业构建的别名表或渲染插件不解析逗号串，回退单一本地化中文族名（如 `"微软雅黑"`）。

**档 2 官方原生插件模板 `lgfont.c`**（仅调 `AddFontResourceExW(..., FR_PRIVATE, NULL)`，退进程自动卸载；配套 `lgfont.def` 确保 32/64 位均导出无 `@` 修饰的 `V2Link` / `V2Unlink`）：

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

配套 `lgfont.def`（**32 位必需**：无 `.def` 时 `x86-windows-gnu` 会将 `__stdcall` 导出修饰为 `V2Link@4` / `V2Unlink@0`，导致 32 位引擎无法加载）：

```text
EXPORTS
V2Link
V2Unlink
```

编译命令（64 位产出 `plugin64/lgfont.tpm`；32 位产出 `plugin/lgfont.tpm` 时将 `x86_64-windows-gnu` 换为 `x86-windows-gnu`）：

```text
uv run --with ziglang python -m ziglang cc -target x86_64-windows-gnu -shared -O2 -s lgfont.c lgfont.def -o lgfont.tpm -lgdi32 -lkernel32
```

## 3. 字体生效三道排雷

按字体从静态配置到运行期消息层的完整生命周期，依次排查以下 3 处：

1. **配置源头清障与移除日文 `.tft` 默认项**：
   - 核实目标声明处于真实生效区（跳过 `/* ... */` 等注释掉的废弃配置块），同步覆盖 `.ks`（`[font face=...]` / `[deffont]`）、`Config.tjs`（`userFace`、`fontName`、`rubyName`）、`MessageLayer.tjs`、`HistoryLayer.tjs`、`ExtHistoryLayer.ks` 及商业版 `font/deffontmap.tjs` / `default.tjs`。
   - 凡存在 `font/embfontlist.tjs` 且含日文 `.tft` 项（尤其是 `"deffont" => true`），**必须直接移除或替换该条目**，防止仅含日文 JIS 字形的 `.tft` 劫持默认字体或覆写 `MessageDefaultFontFace`；不可靠猜测全局禁用开关跳过此步。
2. **初始化后与旧存档统一收口（不改原存档）**：
   - **明文 `MainWindow.tjs`（传统 KAG3）**：启动时会用 `savedata/*sc.ksd` 中的 `scflags.chDefaultFace` 覆盖默认字体。在读取处追加条件映射：命中本作原默认日文字体或常见日文/坏字体（如 `"ＭＳ Ｐ明朝"`、`"ＭＳ 明朝"`、`"ＭＳ ゴシック"`、`"MS PMincho"`、`"スキップ"`、`"SimSun"`）时切为新字体，**保留玩家自选的其他目标语言字体**。
   - **`MainWindow.tjs` 为 `TJS2100` 字节码或存在初始化后重置字体的商业构建**：无法直接改 `MainWindow.tjs`，须在实查确认执行的明文初始化后钩子（如 `addAfterInitCallback`）中，确认私有字体文件存在且 `kag.chDefaultFace` 命中上述旧字体白名单后，**一次性同步更新 `kag.chDefaultFace` 及 `kag.fore.messages`、`kag.back.messages` 全部消息层的 `userFace`、`fontFace`、`font.face`**。仅改 `kag.chDefaultFace` 不够——`MessageLayer.resetFont()` 会读取图层缓存的 `userFace`，未同步更新会立刻打回原形。
3. **默认 Regular 与关闭双层加粗**：
   - 默认选用 `LGBaseFont-Regular.ttf`（仅在原作明显使用极细字或用户要求粗体时选 `LGBaseFont-Bold.ttf`）；
   - 将 `Config.tjs` 与 `HistoryLayer.tjs` 的 `defaultBold` / `fontBold` 置 `false` 防 GDI 伪粗体发糊；若游戏从旧 `.kdt` 存档的 `MessageLayer.restore(dic)` 恢复 `defaultBold = true`，一并拦截或重置。

# 补丁挂载拓扑排雷

1. **`patch.xp3>` 根目录扁平铁律**：多数 KAG3 / KAGEX 仅注册 `Storages.addAutoPath(exePath + "patch.xp3>")`，不会自动注册子目录；带子目录打包会导致成员静默失效，必须传 `buildXp3(entries, { flatten: true })` 扁平化为小写纯文件名。
2. **根目录文件被 `data.xp3>` 遮蔽**：位于 `data.xp3` 根目录的脚本（如商业版 `AppConfig.tjs`）即使扁平放入 `patch.xp3` 仍可能命中 `data.xp3>`；经 `Storages.getPlacedPath()` 检出后，在已成功覆盖的 `patch.xp3>config.tjs` 末尾显式执行 `Scripts.execStorage(System.exePath + "patch.xp3>appconfig.tjs");` 并在需要时刷新 `System.title`。

# 隔离副本原生引擎探针与截屏核验协议

无需安装重型 GUI 自动化驱动，在隔离副本目录用原生 TJS 探针 1–5 秒即可完成全量核验与截图：

1. **按 `Initialize.tjs` 实查选择探针入口**（不可盲假设 `AfterInit2.tjs` 生效）：
   - **`Initialize.tjs` 显式加载散装 `AfterInit2.tjs` / `Override2.tjs`（常见于 KAG 3.32）**：优先用根目录临时 `AfterInit2.tjs`；若生产补丁已占用，改用 `Override2.tjs` 解耦。
   - **未加载散装 `AfterInit2.tjs`（常见于早期 KAG 3.28 与商业 KAGEX）**：改用临时 `patch2.xp3`（挂载在 `patch.xp3` 之后、优先级最高）覆写 `first.ks` / `default.tjs` / `config.tjs` 注入探针，测完即删，零污染 `patch.xp3`。
2. **启动隔离与双态核验**：
   - 以独立存档路径启动：`spawnSync(exe, ["-datapath=" + isoSaveDir], { cwd: isoDir, timeout: 15000, windowsHide: true })`（商业版可加 `-debugwin=no -sound=no`）；若构建以同目录 `.cf` 固定 `datapath`，同步清理或改写隔离副本内的 `.cf`。探针末尾调用 `System.exit()`，超时强制终止。
   - 原游戏目录存在旧存档（如 `savedata/*sc.ksd`）时，在隔离副本中分别用**空存档**与**旧存档副本**各跑一次核验，绝不修改原目录存档。
3. **探针核验清单与防挂死规则**：
   - **报告落盘**：探针结果直接用 TJS `Array.save()` 写 UTF-16LE 文件，不依赖各版本差异大的 `Debug.logToFile()`。
   - **补丁命中与剧本解析**：调用 `Storages.getPlacedPath(name)` 断言全部补丁成员 100% 指向目标补丁；用 `new KAGParser()` 静态扫描全量 `.ks` 前**先设 `processSpecialTags = false`**（防求值未初始化宏或外部对象报错挂起）；商业剧本经 `Plugins.link("psbfile.dll"); new PSBFile().load(name)` 全量校验。
   - **真实消息层字体与行宽断言**：游戏初始化完成后，直接读取并断言 `kag.chDefaultFace`、`kag.current.userFace`、`kag.current.fontFace`、`kag.current.font.face`，随后调用 `kag.current.resetFont()` 复核仍命中目标字体，再用该真实消息层字体调用 `getTextWidth()` 实测最宽剧情行像素。
   - **真实画面截屏**：直接对游戏真实窗口或真实消息层截 24-bit BMP（`kag.lockSnapshot(); kag.snapshotLayer.saveLayerImage(System.exePath + "cap.bmp", "bmp24"); kag.unlockSnapshot();` 或 `kag.current.saveLayerImage(...)`），直接传入 `ws.emitImage()` 肉眼验收（原生支持 BMP，无需转 PNG）。严禁新建独立 `Window`/`Layer` 手动赋值 `font.face` 冒充真机字体验收。
   - **防转场崩溃**：推进剧情切忌在未确认状态时用裸 `Timer` 硬调 `kag.process()`（撞上 `[trans]` 会触发 `beginTransition` 异常），应改在测试副本的 `[s]` / `[l]` 停顿点注入跳转或等 `kag.inTransition` 结束。
   - **日志与清理**：读 `krkr.console.log`（UTF-16LE）确认零异常；测完彻底清理隔离目录、探针与 `patch2.xp3`。

# TJS2 三大高频语法暗雷

编写运行时补丁或自动化探针脚本时，务必防范以下三处与 JavaScript 截然不同的 TJS2 语义：

1. **函数没有词法闭包捕获**：局部函数或 `Timer` 回调直接访问外层局部变量会在运行时抛出 `メンバ "xxx" が見つかりません`。必须改为显式函数参数传递，或把状态挂到目标对象属性并用 **`incontextof target`** + `this.*` 访问。
2. **非空字符串取逻辑非 `!"abc"` 结果为 `true`**：TJS2 对字符串做 `!` 运算时先隐式转为数值 `0` 再取反。判断字符串是否为空必须显式写成 **`typeof s != "String" || s === ""`**，严禁写 `!s`。
3. **空字符串 `""` 查字典可能报类型错误**：部分构建中用空串 `""` 索引 TJS 字典会读到对象自身属性并抛出类型错误。用动态译文或变量作为字典键前必须先确保非空。
