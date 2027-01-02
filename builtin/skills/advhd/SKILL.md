---
name: advhd
description: 翻译、审校、分析、修改 AdvHD（WillPlus / ADV Player HD）游戏（AdvHD.exe、Rio.arc、TRio.arc、Script.arc、*.ws2、*.WSC）前必须加载
---

内置解析器不识别 AdvHD（`WillPlus` / `ADV Player HD`）封包与二进制剧本，本体文本须经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖**初代 `.WSC`（`ARC v1`）**与**现代 `.ws2`（`1.5.x`～`1.9.x` `ARC v2` + Lua `5.1`/`5.3`）**全代际，统一走「**SJIS 安全隧道（Lua `5.3` UTF-8 槽走原生 UTF-8）+ 32 位 `winmm.dll` 代理（0 字节改主程序）+ 私有校准 `LGBaseFont-AH.ttf`**」路线。

- 跨代码页通则、32 位代理构建与隔离目录安全红线按需读取 `generic-package` 的 `references/win32-compat.md`；
- AdvHD 五大底层故障面、`buildAdvhdHooksC()` 挂钩契约、DPI 抓图规程与实机排障按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

调用 `inspectAdvhdDir(dirPath)` 一站式定型（自动排除 `unins*`/`setup`/`launcher` 等辅助程序，流式只读 `.arc` 索引，不将百兆音画载荷读入内存）：

- **初代 `legacy-wsc`**：`ARC v1`（`Rio.arc` 内含 `.WSC`），无 Lua；`inspectAdvhdDir()` 自动提取主窗标题及 PE `RT_DIALOG`/`.rdata` 启动设置框（`起動設定`）文案。因初代走纯 ANSI 对话框，在简中系统下不汉化会导致静态标签截断且下拉框必出 GBK 乱码，**启动设置框默认必提必译**（0 字节改 EXE）。
- **现代 `modern-ws2`**：`ARC v2` + `lua5.1.dll`（含 `1.7.x` 延迟导入）或 `lua5.3.dll`（`1.9.x`）。原生启动框走 Unicode 无乱码（`1.7+` 或带 `AdvHDLang.dll` 版本在简中系统下自动回退 `1033` 英文 `Settings`），**默认不改写**，按需可启用 `uiTranslations` 扩展。
- **路由剧情包防漏提**：`AdvHD 1.9+` 常将 `Rio.arc` 仅用作无对白宏包，真实剧情由 `ArcFileName.lua` 路由至 `Rio1.arc`、`Rio2.arc` 或 `TRio.arc`，**一律以 `inspectAdvhdDir().scenarioArcs` 为准**，严禁只扫 `Rio.arc`。
- **PE 内嵌 `Script.arc` 与裸封包回退**：根目录无外置 `Script.arc` 但命中 `scriptArcSource === "embedded-rsrc"`（如 `1.7.x`）时，自动从主程序提取调查，写回时输出外置 `Script.arc` 经 `winmm.dll` 0 字节覆盖；若仅提供无主程序 `.exe` 的裸 `.arc` 目录，自动按 `ARC v1`/`.WSC` 或 `ARC v2`/`.ws2` 定型并回退内置 `DEFAULT_WS2_OPCODE_TABLE`。

## 材料归属与排除边界

|材料形态|来源与原语|归属与排除原则|
|---|---|---|
|初代 `.WSC` / 现代 `.ws2`|`scenarioArcs` 经 `buildAdvhdPackageItems()`|自动提取对白、说话人（现代自动剥离 `%LC`/`%LF`/`%LR`）、选项、初代章节/浮动文字，自动跳过纯 `%O`/`%P`/`%K` 无字控制指令；资源名与 `Pan.dat` 严格只读（现代同步核对 `extraNonAsciiType6`）|
|界面脚本 `Script.arc`|外置或内嵌包经 `inspectScriptArc()`|一站式提取窗口标题、速度样句（自动剥离 `lua_sample_name` 的 `%LC`）、Lua `5.3` `SaveDataTimeTxt` 存档日期/星期/上下午（`lua_save_time`）与回想标题，自动过滤 `サンプルタイトル\d+` 与全角数字字宽废槽。**必须核对 `galleryAudit`（角色前缀与同包 URL）**，若命中体验版/前作残留死模板则传 `excludeGalleryTitles: true` 剔除。`Script.arc` 内 `.lua` 为未加密字节码，严禁按剧本解密|
|初代启动设置框|主程序 `.rsrc` / `.rdata` 经 `extractLegacyStartupUi()`|**初代默认纳入 `.generic`**（`legacy_ui_exact` / `legacy_ui_fragment`），运行期由 `winmm.dll` 零改 EXE 汉化|
|外置 `.txt` 与 `.ini`|根目录说明文档、`License/`、`SETUP.INI` / `launcher.INI`|面向玩家的日文说明与日文许可（`readme.txt`、`インストール方法.TXT`、`License/license.txt`）走内置非读物 `TXT` 单语导出 `UTF-8`，**严禁强写回 `CP932`**；英文第三方开源协议与 `Runtime/` 排除；`CP932` `.INI` 默认排除，仅 `utf16le-bom` 且需汉化启动器显示名时开启 `includeUnicodeIni: true` 入 `.generic`（硬锁 `GAMETITLE`/`SAVEDIR` 只读）|
|UI 贴图、字体与运行库|`SysGraphic.arc`（`.pna` 多图层贴图）、`Fonts.arc`、`AdvHDLang.dll`、`emotedriver.dll`、主 `.exe`|默认 0 字节原样保留。`SysGraphic.arc` 含标题按钮、退出确认弹窗及系统设置全套标签与底部 `インフォメーション` 悬停说明，属图像贴图不改；`Fonts.arc` 由 `winmm.dll` 统一重定向至校准 `LGBaseFont-AH.ttf`|

# 导入准备

## 原语拷贝与核心接口

`advhd.mjs` 零外部依赖，调查时经 `@lg-skill/advhd/scripts/advhd.mjs` 导入；封包时将 4 个脚本拷入 `work/pkg/`，包内写回脚本仅用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/encoding.mjs"), "work/pkg/encoding.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
await copyFile(ws.skillPath("advhd", "scripts/advhd.mjs"), "work/pkg/advhd.mjs");
```

|原语导出|核心契约与要点|
|---|---|
|`inspectAdvhdDir(dir)` / `inspectScriptArc(input)`|目录流式定型（`scenarioArcs`、`legacyStartupUi`、`galleryAudit`）与 `Script.arc` 扫描（`uiStrings`、`skippedPlaceholders`、`galleryAudit`）|
|`buildAdvhdPackageItems(dir, opts?)`|一键产出单包 `items`、`rawFiles` 与现代 `ws2OpcodeTable`；支持 `includeLegacyStartupUi`（默认 `true`）、`includeUnicodeIni`（默认 `false`）、`excludeGalleryTitles`（默认 `false`）|
|`normalizeAdvhdTranslationItem(item, opts?)`|按 `newlineStyle` 自动将 `"escaped_n"` 真换行还原为字面量 `\n`（保留 `"lf"` 真换行）、去重 `namePrefix` 并报告 `%K`/`%P` 前残引号|
|`writebackAdvhdPackage(opts)`|通过注入 `deps` 一站式完成归一化、封包/Lua/Unicode `.INI` 写回、校准字体生成、32 位 `winmm.dll` 编译与全部 5 项落盘只读门禁（现代版若置于非 ASCII 混合路径可传 `enablePathBridge: true`）|
|`readLuaStrings(buf)` / `inspectWillPlusIni(input)`|按需底层抽查：`readLuaStrings(buf)` 返回 `{ luaVersion, constants: [{ constIndex, textUtf8, textCp932, hasNonAscii }] }`（注意不是 `.strings`）|
|`buildAdvhdHooksC(opts)` / `readArc` / `read*` / `patch*` / `verify*`|按需底层定制与单点排查|

## 单包冻结、薄包装写回与 Dry-run 铁律

- **单包冻结**：将 `buildAdvhdPackageItems().rawFiles` 中有条目的底稿按 `rawName` 放入 `raw/`（0 条目空壳宏 `Rio.arc` 不入包；现代版同目录落盘 `ws2_opcode_table.json`），连同 ~25 行薄包装 `writeback.mjs` 封入单个 `.generic`；绝不将 `LGBaseFont-*.ttf`、主 `.exe` 或音画大包打入 `.generic`。
- **标准薄包装 `writeback.mjs`**（包内自包含，供封包 Dry-run 与正式导出共用）：

```js
import { uv } from "@lg/uv";
import { writebackAdvhdPackage } from "./advhd.mjs";
import * as enc from "./encoding.mjs";
import * as font from "./font.mjs";
import * as proxy from "./proxy-dll.mjs";

export function runWriteback({ rawDir, itemsPath, outDir, baseFontPath, buildDir, ...rest }) {
  return writebackAdvhdPackage({
    rawDir, items: itemsPath, outDir, baseFont: baseFontPath, buildDir, ...rest,
    deps: { ...enc, ...font, ...proxy },
    uvRunner: (args) => uv.run(args),
  });
}
```

- **封包前 Dry-run 铁律**：调用 `pack()` 提交入工程前，**必须先在 `work/` 用冻结底稿与未改 `items.json` 实跑一次 `runWriteback()`**，确保校准字体、32 位 `winmm.dll` 编译与 5 项 `verify*` 门禁 100% 绿灯后再封包，杜绝带病入库。
- **`text-preserve` 保护规则**：按实际命中将 `%K`、`%P`、`%N`、`%L[A-Za-z]` 与双字符字面量 `\n` 纳入保护（`.WSC`、`.ws2` 及 Lua `5.3` 样句换行均为双字符 `\n`，仅 Lua `5.1` 样句为真换行 `0x0A`，由 `newlineStyle` 自动记录）。**严禁把含待译正文的 `{正文:注音}` 整段纳入保护**。

# 原稿与条目

|条目类别|公开字段|`items.json` 私有定位字段|写回编码契约|
|---|---|---|---|
|现代对白 / 孤立说话人 / 选项 / 自定义串|`name?`, `message`|`kind: "ws2_line" \| "ws2_speaker" \| "ws2_choice" \| "ws2_extra"`、`arc`、`file`、`msgOpOffset` / `speakerOpOffset` / `opOffset`、`choiceIndex?` / `argIndex?`、`namePrefix?`、`newlineStyle`|SJIS 隧道；自动还原 `%LC`/`%LF`/`%LR`（`extraNonAsciiType6` 确认可见文本时用 `ws2_extra` + `{ opOffset, argIndex }`）|
|初代对白 / 旁白 / 选项 / 章节 / 浮动|`name?`, `message`|`kind: "wsc_talk" \| "wsc_msg" \| "wsc_choice" \| "wsc_chapter" \| "wsc_float"`、`arc`、`file`、`opOffset`、`choiceIndex?`、`newlineStyle`|SJIS 隧道；`wsc_chapter <= 120 B`，`wsc_float <= 240 B`|
|Lua 标题 / 样句 / 存档日期 / 回想|`message`|`kind: "lua_window_title" \| "lua_sample_name" \| "lua_sample_text" \| "lua_save_time" \| "lua_gallery_title"`、`arc`、`luaFile`、`constIndex`、`encoding`、`namePrefix?`、`newlineStyle`|以条目 `encoding` 为准：Lua `5.3` `GameInfo.lua` 与 `*_utf8.lua` 走原生 `"utf8"`，其余 Lua `5.1`/`5.3` 脚本走 `"tunnel"`；`lua_sample_name` 自动还原 `namePrefix`|
|初代主窗标题与启动框 UI|`message`|`kind: "legacy_window_title" \| "legacy_ui_exact" \| "legacy_ui_fragment"`、`origTitle` / `origText`、`dialogId?`|UTF-16 编入 `winmm.dll`（0 字节改 EXE）|
|Unicode `.INI` 显示键|`message`|`kind: "ini_value"`、`file`、`lineIndex`、`key`、`origValue`|`utf16le-bom` 白名单键安全写回|

- 纯 `%O`/`%P`/`%K` 无字控制指令已由原语自动跳过；`{正文:注音}` 普通假名读音译后剥离假名，仅旁点、双关或异读保留 `{正文:注音}` 结构。

# 翻译后检查

对**全部待写回条目（含透传项）**执行 5 项必检：

|检查项|判定标准|修正动作|
|---|---|---|
|换行风格与 `%K`/`%P` 残引号|调用 `normalizeAdvhdTranslationItem()`：`newlineStyle === "escaped_n"` 绝不含真换行 `0x0A`（保留 Lua `5.1` `"lf"` 真换行）；句中/句尾 `%K`/`%P` 前无残余半角 `"` 或西式弯引号 `“”`|恢复双字符字面量 `\n`、对齐次行全角缩进，将残引号收口为 `」`/`』` 或清除|
|编码与字体全覆盖|全部 `tunnel` 条目零非 BMP 字符；全字符集（含 UTF-8 Lua、主窗标题与启动框 UI）通过 `LGBaseFontAH` `cmap` 0 缺字校验|清除非 BMP 字符与孤立变体选择符|
|非空与 `.WSC` 定长上限|所有非空条目写回后非空且不含 `0x00`；`wsc_chapter <= 120 B`、`wsc_float <= 240 B`|收短超限译文，严禁写空或静默截断|
|控制符、前缀与注音完整|原文与译文的 `%K`/`%P`/`%N` 一致；说话人与 `lua_sample_name` 无重复手写的 `%LC`/`%LF`/`%LR`；无残留普通假名注音 `{...:...}`|补齐变形控制符，剥离重复前缀与普通假名注音|
|跨源译名与锁定键核对|剧情说话人、章节名、窗口/回想标题、启动框与说明文档/Unicode `.INI` 译名一致；未误改锁定路径键|统一分歧译名，还原被误译的程序名或路径|

# 写回与验证

## 1. 脱离 `work/` 独立重建与 5 项只读门禁

正式交付仅凭工程 `.generic` 冻结底稿与只读 `ws.fontsDirectory` 调用包内 `runWriteback()`（即 `writebackAdvhdPackage()`），一次完成重建与全部 5 项落盘只读门禁（**现代版不传 `windowTitle`**，由 `GameInfo.lua` 原生承载）：

1. 每个改动 `.WSC` / `.ws2` 通过 `verifyWsc()` / `verifyWs2()`（全跳转重定位与未改指令恒等）；
2. 每个输出 `.arc` 通过 `verifyArcV1()` / `verifyArcV2()`（排序、偏移连续与未改成员含 `Pan.dat` 恒等）；
3. 改动 `Script.arc` 通过 `verifyArcV2()` + `verifyLuaStrings()`（如有 Unicode `.INI` 同步通过 `verifyWillPlusIni()`）；
4. `verifyCalibratedTtf()` 校验 `LGBaseFont-AH.ttf`（族名 `LGBaseFontAH`）0 缺字；
5. `parsePeExports()` 校验 `winmm.dll` 导出数与系统库完全一致且无 `.lib` 副产物。

## 2. 简体中文 Windows 隔离副本实机验收

在隔离副本中于简体中文 Windows（`ACP = 936`、免转区、免装字体）直启原主程序，严格按 4 步核验（抓图协议见 [runtime-compat.md](references/runtime-compat.md)）：

1. **窗口与 DPI 前提**：**禁止 `Minimized` 启动**；抓图进程先开启 Per-Monitor DPI Awareness，避免截出最小化残条或左上角半截；
2. **过 `#32770` 启动设置框并重枚举主窗**：首次启动若弹出 `#32770` 硬件设置框（初代检查中文静态标签与下拉框无乱码），发送 `WM_COMMAND(IDOK)` 关闭后**按 PID 重新枚举新建的非 `#32770` 游戏主窗 `HWND`**，严禁复用已销毁旧句柄；
3. **零 `#32770` 报错弹窗断言**：过启动框并等待主窗渲染后，枚举同 PID 全部顶层窗，**断言零 `#32770` 错误 `MessageBox`**（杜绝初代 `LCID` / 初始化失败「伪存活」）；
4. **画面与跳转确认**：校验截图有效尺寸与非全黑画面，核验中文标题、字形比例（含 `1.9+` 存档/回想 `Tahoma` 重映射）、无剃头切底及选项跳转；实机问题须回包固化后脱离 `work/` 重建。

# 交付说明

- 产物按原游戏相对路径平铺在单语译文根目录；安装前先备份原目录，覆盖对应剧情 `.arc`（如 `Rio.arc`、`Rio1.arc` 或 `TRio.arc`）、（如有）外置 `Script.arc`、Unicode `.INI` 与说明文档，并将 `winmm.dll` 与 `LGBaseFont-AH.ttf` 放到主程序同级目录（原 `.exe` 0 字节不变）。
- **改写后的 `.arc`、`winmm.dll` 与 `LGBaseFont-AH.ttf` 共用同一套 SJIS 隧道映射，必须成套放置**；**无需安装系统字体、无需挂载日语转区（LE/LR）**，直接双击原主程序运行。

按本游戏实际命中情况补充说明：

|条件|向用户说明|
|---|---|
|原版 `Script.arc` 内嵌于 `AdvHD.exe`（如 `1.7.x`）|外置 `Script.arc` 依赖同目录 `winmm.dll` 生效，切勿删减 `winmm.dll` 或改写原主程序|
|存在 `SysGraphic.arc` `.pna` 多图层 UI 贴图或 CG/视频文字|说明标题按钮、系统设置标签与底部悬停说明栏、退出确认弹窗等图像贴图保持原图，并指明外置说明文档位置|
|现代版首次启动弹出原生硬件设置框（`1.7+` 或含 `AdvHDLang.dll`）|简中系统下自动显示英文 `Settings` 属引擎内置多语资源正常回退，勾选不再显示并点确认后即进入中文游戏|
|游戏自带 `Fonts.arc`（`.PTF`）或 `AdvHDLang.dll`|已 0 字节原样保留，运行期由 `winmm.dll` 接管字体显示|
|受环境限制未推进至全部界面或全路线实机验证|如实区分已实机确认画面与仅通过 5 项落盘只读门禁的范围|
