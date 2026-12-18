---
name: srpg-studio
description: 翻译、审校、分析、修改 SRPG Studio 游戏前必须加载
---

内置解析器不识别 SRPG Studio 游戏，游戏本体文本须经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖全代际 SRPG Studio 容器（`SDTS` 未加密、`SDTS` RC4 旧/新密钥、无魔数 RC2-CBC 旧版）及配套加密语言文件，默认走「**`srpg.mjs` 段级无损读写 + 现代版仅喂 `project.dat` 给 `SRPG_Unpacker.exe` 做 JSON 往返 + 外置垂直校准 `LGBaseFont-SRPG.ttf`（独立族名 `LGBaseFontSRPG`）与 32 位 `winmm.dll` 代理免装直启**」路线。

应用字体铁律、代理构建通则与无打扰抓图清档规范按需读取 `generic-package` 的 `references/win32-compat.md`；SRPG Studio 容器代际、失步降级、字体加载误区与 25 行代理模板、插件按名审计及实机排障按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型与防误判

盘点游戏根目录，**严禁仅凭 `fileVersion < 1140` 盲判加密形态，也严禁跳过未解密的 `.dat` 文件**；用 `inspectDts()`、`inspectLocalizationDat()` 与 `readLanguageDat()` 实测定型：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|主归档 `data.dts`|由 `inspectDts()` 判别：`sdts-plain`（如 `v1112` 无加密）、`sdts-rc4-old`（`v < 1301`）、`sdts-rc4-new`（`v >= 1301`）、`legacy-rc2`（无 `SDTS` 魔数，自动探测有无 16B XOR）|本体文本主容器；通过 `readDtsWorkPayload()` 直接读取脚本段与 `project.dat`，不解包图形与音频资源|
|`language.dat`|`16B XOR + RC2-CBC` 加密串表，由 `readLanguageDat()` 解析 `<II (count, type)` + UTF-16LE 槽|前部为编辑器与调试词条，**仅按语义筛出末尾玩家运行时弹窗与错误提示区**，独立封包|
|`localization.dat`|16 字节全零占位，或加密 `SDAT` 清单；由 `inspectLocalizationDat()` 核验|仅指向 `constants-stringtable.js` 等脚本清单、不含正文时原样保留|
|`runtime.rts`、主 `.exe`、`game.ini`|公共运行时包、32 位 x86 主程序、CP932 运行配置|原样保留；核对主 `.exe` 静态导入 `winmm.dll`；`game.ini` 保留原编码与配置键名，如需中文说明另行整理独立文档|
|外置说明 `.txt`|根目录说明书、操作指南、职员表（常见 CP932 或 UTF-8）|核验编码无乱码后按内置普通文本独立导入，不放入主游戏通用包|
|`environment.evs`、`system.dat`、`Save/` 与媒体|环境数据、存档与贴图/音视频|原样保留；贴图文字仅在用户明确要求时另按 `image` 评估|

## 可译文本与内部身份边界

`data.dts` 内全部候选文本来自 `project.dat` 与明文 UTF-16LE `ScriptSection`，按消费位置筛选：

|来源类别|典型载体与定位|提取与排除原则|
|---|---|---|
|标题与全局|`titles.json`|提取 `windowTitle`、`gameTitle`、`saveFileTitle`|
|地图、据点与回想|`Maps/map_*.json`、`mapcommonevents.json`、`Base/`、`Extra/recollection.json`、`bookmark.json`、`bookmarkevents.json`|提取章节名、地图名、胜负条件、单位名与事件对白；排除 `Base/autoevents.json` 等纯脚本事件、事件 `comment`/`type` 与编辑器列表名|
|数据库与系统词|`players.json`、`classes.json`、`classtypes.json`、`weapons.json`、`WeaponTypes/`、`items.json`、`skills.json`、`states.json`、`difficulties.json`、`shoplayout.json`、`fusionsettings.json`、`Terrain/`、`CommandLayout/*.json`、`CommandStrings/`、`ResourceLocation/strings.json`|提取玩家可见名称、说明、命令按钮与系统词；`NPCSettings/` 仅提取玩家可见角色；排除 `Variables/`、`fonts.json`、资源路径与 `ダミー`/`デバッグ` 占位项|
|`project.dat` 漏导出槽|`scanProjectUtf16Slots(projectDat)` 与 `-c` 导出集的差集|补查工具 `-c` 漏导出的正文（如滚动职员表 `getStaffRollString()`、部分职业说明或通关标记）；职员表在 `eventcommand\eventcommand-messagescroll.js` 消费点替换，其余漏槽在 `-a` 后经 `patchProjectUtf16Slots()` 按序写回|
|系统字串表与插件|`readDtsWorkPayload().scripts` 中的 `constants\constants-stringtable.js`、插件脚本及 JSON 内 `customParameters`|`scripts[].name` 使用反斜杠且**不含 `Script\`/`Plugin\` 顶层前缀**（非内置子目录项即为插件）；用 JS AST 解析器（如 `acorn`）提取可见字面量，跳过 `root.log` 调试输出、纯符号与通用缩写（`HP`、`Lv`、`Ex`、`%`）|
|内部查表键与分组|`classesgroups.json`、`ResourceLocation/screens.json` 与插件脚本中的 `getName()` 比较|提取前全量审计按名查找：纯内部查表键保持原值；既显示又被插件按名查找的名称正常翻译、确保无重名碰撞，并在插件查找入口注入 `{原名: 译名}` 映射|

# 导入准备

## 底层原语与自包含打包

容器读写、加密、文本槽替换、字体校准与 32 位代理脚手架一律复用零外部依赖模块，禁止引入 `pycryptodome` 或 `fonttools`，也禁止再调用 `SRPG_Unpacker.exe` 做整包解包或整包重封。封包时经 `ws.skillPath` 拷入 `work/pkg/`，仅使用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("srpg-studio", "scripts/srpg.mjs"), "work/pkg/srpg.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
```

|模块|核心导出|用途与硬约束|
|---|---|---|
|`./srpg.mjs`<br>归档与校验|`inspectDts`、`readDtsWorkPayload`、`writeDts`、`verifyDts`|识别全代际归档；`SDTS` 仅随机读取尾部脚本与项目段，写回时流式直拷媒体前缀（根绝多点文件名截短）；`verifyDts` 落盘校验媒体前缀零改动、尾块与目标段一致|
|`./srpg.mjs`<br>语言文件与槽位|`inspectLocalizationDat`、`readLanguageDat`、`writeLanguageDat`、`verifyLanguageDat`、`scanProjectUtf16Slots`、`patchProjectUtf16Slots`|零依赖处理 `localization.dat` / `language.dat` 与 `project.dat` 二进制文本槽；写回均校验精确匹配并配独立只读门禁|
|`./font.mjs`|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|从只读 `ws.fontsDirectory/LGBaseFont-Regular.ttf` 现场生成独立族名 `LGBaseFontSRPG`、垂直比例 `0.86 / 0.14` 校准副本，并校验全表与 `cmap` 0 缺字|
|`./proxy-dll.mjs`|`parsePeExports`、`buildProxyScaffold`、`ZIG_CC_X86_BASE_ARGS`|解析本机 32 位 `SysWOW64\winmm.dll` 全量导出表（`enableTunnel: false`），生成 `.def`、转发跳板与 `lg_proxy_core.h` 并校验成品导出表|

## 写回路线与分包约束

|写回路线|适用条件|处理方式|
|---|---|---|
|**路线一：段级读写 + `project.dat` JSON 往返**（现代 `SDTS` 默认）|`inspectDts()` 为 `sdts-*` 且 `SRPG_Unpacker.exe` 可无损往返|用 `readDtsWorkPayload()` 导出 `project.dat` 与 2 字段 `config.json`（`{"fileVersion", "segments"}`）供 `SRPG_Unpacker.exe -c / -a` 使用；工具来自 https://github.com/Sinflower/SRPG-ToolBox （写回脚本校验 SHA-256，随包保留工具与许可）；最后由 `writeDts()` 合并脚本段与新 `project.dat`|
|**路线二：局部二进制槽替换**（旧版或失步降级）|`legacy-rc2` 旧版归档，或超前/异构 `project.dat` 触发工具失步|按 [runtime-compat.md](references/runtime-compat.md) 用 `scanProjectUtf16Slots()` 定位显示槽与字体槽，写回时用 `patchProjectUtf16Slots()` 原地替换并由 `writeDts()` 同步更新容器偏移与加密|

- **合并单包**：`data.dts` 内全部来源（`project.dat` JSON、漏槽、系统字串表、插件、`customParameters` 与代理钩子 `hooks.c`）合入**单个 `.generic` 包**，只产出一个 `data.dts`；`language.dat` 单独成包并冻结原文件底稿。
- **严禁大主包与共享字体入包**：绝不把数十至数百 MB 的 `data.dts` 或 21 MB 的 `LGBaseFont-*.ttf` 塞进 `.generic`。包内仅记录原 `data.dts` 的相对路径与 SHA-256（原游戏目录记入工程知识「本地路径」）；导出时现场读取原包与只读 `ws.fontsDirectory`。
- **修订已有通用包**：经 `files.replaces` 替换包前先导出当前 `items` 快照，替换后按私有定位复核 `contested` 同文异译项与 `EXCLUDED` 状态，防自动继承造成漂移。

# 原稿与条目

- **对白姓名与派生 `speaker`**：`-c` 导出消息事件里的 `speaker` 是工具反查的参考上下文，敌方事件中可能错指主角，仅可作为条目的 `name` 参考（排除 `No Speaker`、`Unknown_*`），**绝不向 `speaker` 写回**。实际说话人来自 `players.json`、`NPCSettings/` 与地图单位的 `name`；部分作品把说话人写在正文首行（`角色名\n「对白」`），翻译与审校时须保留首行姓名。
- **英文界面项补译**：`constants-stringtable.js`、`difficulties.json` 与插件常含英文界面词（如 `no data`、`Chapter`、`File`、`Press Space`、`PLAYER`、`ENEMY`、`Normal`、`Easy`），在非英语工程中常被判为 `LANGUAGE_SKIPPED`；须筛出其中玩家可见项单独补译，固定缩写、按键名与网址保持原样。
- **同文异义与跨地图一致性**：按包内坐标区分语境（例如 `ロード` 在职业表中译「领主」、在菜单中译「读取」）；`Maps/map_*.json` 各自存储一份单位与敌兵名称副本，须按相同原文跨地图聚合对齐。
- **换行与控制符保护**：本引擎无内置 `text-preserve` 预设，扫描全工程实际出现的标记后按 `text-preserve` 配置自定义保护规则，并记录原文 `\r\n` 换行风格以便写回还原：

|语法形态|语义|处理规则|
|---|---|---|
|`\C[n]`、`\fw[n]`、`\fs[n]`、`\sp[n]`、`\at[n]`、`\cdb[n]`|颜色、字重、字号、语速、角色与数据库引用|整段保留|
|`\va1[n]`～`\va6[n]`、`\T`、`\.`、`\_`|变量值、回合数与停顿|`\T` 须加边界限制（`\T(?![A-Za-z])`），避免误伤普通字母|
|`%s`、`%d`、`{0}`|脚本与 `language.dat` 格式化占位符|保持类型、数量与顺序一致|

# 翻译后检查

译文写入后，对**全部待写回条目（显式含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|控制符、占位符与换行|检查 `TEXT_PRESERVE`、`LINE_COUNT_MISMATCH` 警告，核对反斜杠控制符、占位符计数与原文行数（含分页空行及 `\r\n` 风格）|恢复损坏或错位标记，补齐吞并的空行|
|英文界面与首行姓名|复查 `LANGUAGE_SKIPPED` 中的玩家可见项，以及原文首行带说话人的对白|补译遗漏的英文界面，补回误删的首行姓名|
|跨地图单位与按名查找|聚合核对各 `Maps/map_*.json` 重复单位/兵种译名，核对参与插件按名查找的对象译名零碰撞且映射全覆盖|统一分裂译名，消除重名冲突并同步映射表|
|脚本字面量安全与语法|检查改写脚本中无 `\0` 与孤立代理项，转义 `\u2028` 与 `\u2029`，全量通过 JS 语法校验|修复非法转义或语法错误|
|校准字体 `cmap` 门禁|汇总全部待写回正文与姓名（含 `language.dat` 与透传项），调用 `verifyCalibratedTtf(fontBuf, { familyName: "LGBaseFontSRPG", ascentRatio: 0.86, descentRatio: 0.14, lineGap: 0, requiredChars })`|存在缺字时更换完整覆盖目标语言的源字体，禁止扭曲译文迁就缺字|

# 写回与验证

## 1. 独立重建与只读门禁

1. **双往返与独立重建**：封包前完成零改动逐字节往返与真实中文样例往返；正式交付脱离既有 `work/`，在空白子目录仅凭 `.generic` 材料、`writeback.input_path`、本机原 `data.dts`（先校验 SHA-256）与只读 `ws.fontsDirectory` 独立重建全部成品。
2. **字体槽与产物生成**：
   - 现代版将 `fonts.json` 全部字体槽的 `fontName` 改为 `LGBaseFontSRPG`（保留原槽数、字号及其他属性）；旧版经 `patchProjectUtf16Slots()` 替换对应 `ＭＳ ゴシック` 等字体槽；
   - 执行 `SRPG_Unpacker.exe project.dat -a -o <补丁目录>` 时，补丁目录**必须包含完整 JSON 树**（不能只放修改过的单个文件）；
   - 由 `font.mjs` 现场生成 `LGBaseFont-SRPG.ttf`，由 `proxy-dll.mjs` 与包内 `hooks.c` 编译 32 位 `winmm.dll`。
3. **落盘只读门禁**（直接读取落盘最终文件，不复用内存中间态）：
   - `verifyDts(outDts, origDts, { scripts, projectDat })`：断言媒体前缀逐字节零改动、`Material` 尾块一致、脚本与 `project.dat` 回读无误；现代版额外对回读出的 `project.dat` 重跑 `-c` 核对修改字段（忽略派生 `speaker`）；
   - `verifyLanguageDat(outLang, origLang, updates)`（如处理了 `language.dat`）：断言全部槽位精确一致；
   - `verifyCalibratedTtf(outFont, ...)` 与 `parsePeExports(outWinmm)`：断言字体全表校验和、独立族名、垂直度量、0 缺字及代理 DLL 与本机 32 位系统 `winmm.dll` 导出表 100% 一致。

## 2. 运行时兼容门禁与隔离副本实机核验

写回与验收前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**。在独立游戏副本目录（保留原目录与用户旧档，清 `Zone.Identifier`）直接双击等价启动原主程序，收集 **4 项实机证据**：

1. **独立族名 A/B 盲测**：先在不放 `winmm.dll` 下启动截阴性对照图（确认回退系统字体、排除本机预装同名字体假阳性），再放入 `winmm.dll` 与 `LGBaseFont-SRPG.ttf` 截阳性图，经 `ws.emitImage()` 肉眼确认命中圆润的 `LGBaseFontSRPG`。
2. **标题、菜单与垂直对齐**：确认窗口标题、主菜单按钮及代表性说明/对白框无乱码、无缺字、无明显偏沉或剃头/剃脚。
3. **插件与改写脚本运行态**：若修改了插件按名引用、职员表或复杂脚本，推进至对应画面确认无脚本报错弹窗。
4. **正常退出解锁与回包固化**：通过 `WM_CLOSE` 正常关闭游戏并确认 `LGBaseFont-SRPG.ttf` 已干净解锁；实机发现的任何问题经 `files.replaces` 回包固化后再独立重建复验；交付目录严禁残留测试存档、日志或截图。

# 交付说明

每次交付都明确说明安装方式、版本匹配与配套字体关系：

- 先备份原游戏目录，将交付目录全部产物按原相对路径覆盖到可执行程序同级位置，保留原 `.exe`、`runtime.rts`、`game.ini` 与存档。
- 明确说明 **`data.dts`、`LGBaseFont-SRPG.ttf`（基于 `LGBaseFont-Regular.ttf` 经 `0.86 / 0.14` 垂直度量校准、独立族名 `LGBaseFontSRPG`）与 `winmm.dll` 须成套同级放置**，**无需安装系统字体、无需挂载日语转区**，直接双击原主程序运行。
- 补丁仅适用于本次对应的游戏版本（例如体验版补丁不可覆盖正式版）。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|包含已译的 `language.dat`|随 `data.dts` 一并覆盖至根目录，用于翻译原生退出与错误弹窗提示|
|档案版本高于工具声明上限，或旧版采用局部二进制槽替换|说明版本差异与处理路线，建议在游戏内抽查剧情、菜单与战斗流程|
|用户明确拒用代理 DLL 而改走手工装字止损路线|说明须先双击安装随附 `LGBaseFont-SRPG.ttf` 才会显示目标字体，否则将回退系统字体|
|存在未处理的贴图文字、原生窗体或外置说明文档|如实说明保持原文的标题美术/插图/底层弹窗范围，以及外置说明替换位置|
|受环境限制未完成全流程、旧档兼容或实机画面验证|区分已实机截屏确认与仅静态回读验证的边界，建议备份旧档后抽查关键流程|
