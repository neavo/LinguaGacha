---
name: reallive
description: 翻译、审校、分析、修改 RealLive 游戏前必须加载
---

内置解析器不识别 RealLive 游戏（且常把二进制 `Seen.txt` 误判为纯文本），游戏本体文本须经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 RealLive `v1.3`～`v1.6`（场景编译器 `10002` 与 `110002`、平铺根目录与 `REALLIVEDATA/` 双布局），默认走「**SJIS 安全隧道编码 + 32 位 `winmm.dll` 系统代理（0 字节改主程序）+ 从 `ws.fontsDirectory` 现场校准生成的私有 `LGBaseFont`**」路线，实现免转区、免安装字体与正文/标题/菜单全简体中文显示。

跨代五层故障面、32 位 `winmm.dll` 代理挂钩与编译规范、字体度量与旧档排雷、可选原生对话框处理、隔离副本实机验收协议与无 DLL 降级边界，按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型与防误判

先盘点游戏根目录与 `REALLIVEDATA/`，**严禁凭文件名把 `Seen.txt` 当纯文本导入**，先用 `isSeenArchive()` 核验二进制归档头，再按实际存在的载体分类记录：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|场景脚本归档|根目录 `Seen.txt` 或 `REALLIVEDATA/Seen.txt`|调用 `readSeenArchive()` 与 `parseSceneHeader()` 核验场景数、索引外尾块及编译器版本（`10002` 无二次加密；`110002` 在解压后 `[256:513]` 含 16 字节单作二次 XOR 密钥，可用 `detectSecondaryKey()` 跨场景探测并校验）|
|游戏主配置|根目录 `Gameexe.ini` 或 `REALLIVEDATA/Gameexe.ini`（CP932）|用 `parseGameexeIni()` 核查 `#CAPTION`、`#SYSCOM.*`、`#KOEONOFF.*`、存读档提示、是否存在 `#NAMAE` 姓名映射表及 `#WINDOW.*.MOJI_CNT` 排版上限|
|启动器配置|`REALLIVEDATA/Start.ini`（可选，伴随 `Start.exe`）|核查 `TITLE_NAME` 与 `SHORTCUT_NAME`（其余图标、可执行名、手册路径保持原样）；确认 `Start.exe` 是否静态导入 `WINMM.dll`|
|主程序与清单|`RealLive.exe`、`Start.exe` 及外置 `.manifest`|检查 32 位 PE 导入表（确认 `RealLive.exe` 导入 `WINMM.dll` 与是否导入 `GetTimeZoneInformation`/`VerQueryValueA`）；检查外置 `.manifest` 是否含 `requireAdministrator`|
|外置说明与手册|根目录 `.txt`、`マニュアル/manual.htm` 等|纯 `.txt` 核验 CP932 解码后按内置文本独立导入；`.htm`/`.html` 按 `generic-package` 单独封装，不并入游戏核心包|
|媒体与色调曲线|`.g00`、`.pdt`、`.nwa`、`.ovk`、`.koe`、`.ogg`、`.mpg`、`.tcc`/`.tcr`|默认保持原样，不提取图内文字与音视频；仅当用户明确要求重绘标题按钮等 `G00 Type 2` 贴图时单独处理，且含透明通道图块的透明标记必须置 `1`（置 `0` 会渲染黑底）|

## 可译文本与内部身份边界

|来源类别|典型载体与定位|提取与排除原则|
|---|---|---|
|剧情对白与旁白|`scanSceneBytecode()` 的顶层 `dialogue` 段|连同 `【姓名键】` 分离语境后提取正文；排除 `ＳｅｅｎＥｎｄ`、`名無し` 系统哨兵与纯资源路径|
|分支选项、副标题与输入提示|`select(0,2,*)` `{ ... }` 内的 `choice`、`title` `(1,4,0)`、`inputPrompt` `(1,4,1313)`|均为面向玩家的文本；其中 `title` 与 `inputPrompt` 经 Win32 原生控件显示，走代理主路线时共用同一套 SJIS 隧道；`strAssign` `(1,10,0)` 与 `gosubArg` `(0,1,16)` 常混含路径（如 `G00\`）与内部键，须按内容核实后再决定是否提取|
|注音（Ruby）|成对指令 `#\x00\x03\x78`（`argc=0, overload=1` 开启 + `argc=1, overload=0` 关闭附读音）|普通读音注音会拆断整句并残留日文假名，提取时按成对标记定位剥离；仅双关或异读保留注音结构并译为目标语言|
|`Gameexe.ini` 界面文案|`#CAPTION`、`#SYSCOM.*`、`#KOEONOFF.*`、`#SAVE*`/`#LOAD*` 与 `#NAMAE` 第 2 段显示名|排除 `#REGNAME`、`#FOLDNAME.*`、`#SEEN_*`、`#NAME.*`、`#LOCALNAME.*` 等内部键；`#NAMAE` 第 1 段键名与第 3 段语音参数元组严格只读|
|`RealLive.exe` / `Start.exe` 内置资源|`RT_MENU`、`RT_DIALOG` 与 `.rdata`/`.data` 硬编码串|默认不动 EXE，由 `Gameexe.ini` + `winmm.dll` 覆盖主/副标题、右键系统菜单与存读档弹窗；仅在用户明确要求汉化字体/全屏设置弹窗或 `Start.exe` 时按可选独立轨提取，**严禁把 200+ 条 VisualArt's 开发者调试菜单与调试窗体纳入翻译**|

# 导入准备

## 底层原语与自包含打包

全部确定性 `Seen.txt` 归档、加解密、字节码扫描与偏移重定位、`Gameexe.ini` 读写、SJIS 隧道编解码与 TTF 垂直度量校准，一律复用零外部依赖模块 [scripts/reallive.mjs](scripts/reallive.mjs)，禁止联网现抄或手写第二套 XOR/LZ77、跳转重定位或 SFNT 校验和逻辑。

通过 `ws.skillPath` 拷入 `work/pkg/`，封装 `.generic` 时随写回脚本同目录存放，仅使用相对导入 `./reallive.mjs`：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("reallive", "scripts/reallive.mjs"), "work/pkg/reallive.mjs");
```

`reallive.mjs` 导出接口分工与硬约束如下：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`Seen.txt` 归档|`isSeenArchive`、`readSeenArchive`、`writeSeenArchive`、`verifySeenArchive`|严格保留 `80,000 B` 索引表后的尾部附加数据；无替换时逐字节往返；`verifySeenArchive` 断言场景数、尾块与未声明场景零污染|
|场景加解密|`parseSceneHeader`、`decompressScene`、`compressScene`、`detectSecondaryKey`|支持 `v10002` 与 `v110002`（`[256:513]` 16B 二次 XOR）；`compressScene` 默认轻量 LZ77 压缩（可传 `compress: false` 退回无压缩）并同步更新头长度|
|字节码重定位|`scanSceneBytecode`、`formatDialogueBytes`、`patchSceneBytecode`、`verifySceneBytecode`|覆盖 `type=0, mod∈{1,5,6}` 全跳转族（规避 `goto/gosub` 首字节 `0x28` 误判与场景尾边界）、`select(0,2,*)` 选项块与成对 `rubyCommands`；重定位全部跳转与 `52..452` 全部 100 个入口点，内置二次扫描自检|
|`Gameexe.ini`|`parseGameexeIni`、`patchGameexeIni`、`verifyGameexeIni`|按 SJIS 双字节边界扫描引号，锁定 `#NAMAE` 键名与语音参数段只读，拦截非法引号或截断字节；无改动时逐字节往返|
|SJIS 安全隧道|`isSjisLeadByte`、`decodeCp932`、`encodeCp932`、`createTunnelCodec`|原生 CP932 直出；表外 BMP 字符优先分配 EUDC 私有区 `0xF0..0xF7`（与日文 0 碰撞、避 `0x5C`/`0x7F`），预留 `0xF8..0xF9` 供 DLL 动态输入；`exportTunnelCHeader()` 生成 C 表头直编入 `winmm.dll`|
|TTF 度量校准|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|从只读 `ws.fontsDirectory` 源字体现场生成独立族名 `LGBaseFontRL`（默认 `ascentRatio: 0.86, descentRatio: 0.14, lineGap: 0`），校验全表与整文件校验和及 `cmap` 0 缺字|

## 分包与底稿硬约束

- **共享映射合入单核心包**：共用同一套 SJIS 隧道表的 `Seen.txt`、`Gameexe.ini`（以及同轨 `Start.ini`、代理源码 `winmm.c`/`winmm.def` 与依赖声明）封装进**单个核心 `.generic` 包**，确保脚本、配置与代理表永不失步，同时杜绝多包同原文互覆引发的 `contested` 漂移。
- **严禁共享字体或原版 EXE 入 `.generic`**：**绝不把 21 MB `LGBaseFont-*.ttf` 或完整原版 `RealLive.exe`/`Start.exe` 塞进 `.generic` 包**。写回脚本通过参数从只读 `ws.fontsDirectory` 读取源字体现场校准；仅当按可选轨修改 EXE 资源时，将原 EXE 记入工程知识「本地路径」并校验 SHA-256。
- **外置文档与说明独立处理**：外置 `.txt` 走内置文本导入；`.htm`/`.html` 说明书单独成包，不与游戏二进制核心包耦合。

# 原稿与条目

- **结构化私有定位**：场景条目记录 `(sceneId, start, end, kind, nameKey?, rubyMerged?)`；`Gameexe.ini` 记录 `(lineIndex, quoteIndex, key)`；`Start.ini` 记录键名。严禁靠「含日文正则」自举回读定位。
- **说话人键与 `#NAMAE` 分流**：
  - `【姓名键】` 在字节码中必须保留在正文 ASCII 引号之外（写回统一经 `formatDialogueBytes(bodyBytes, nameKey)` 组装，仅对正文加引号），否则姓名会作为正文直接输出。
  - **存在 `#NAMAE` 时**：保持脚本原键不变，仅翻译 `Gameexe.ini` `#NAMAE` 第 2 段显示名并完整保留第 3 段语音参数元组；脚本中出现未注册的 `【姓名键】` 时，通过 `patchGameexeIni(..., { appendNamae })` 追加映射。
  - **不存在 `#NAMAE` 时**：先核查引擎是否支持追加 `#NAMAE`；旧作不支持且确认角色键不绑定语音/立绘索引时，直接以隧道编码写回显示名，禁止再用扭曲译名长度的 1:1 字形替身硬凑。
  - **动态主角名占位符**：全角 `％Ａ`、`％Ｂ`（含 `#NAMAE` 中的 `"％Ａ"`、`"？？？／％Ａ"`）是内置玩家自定义名变量，**必须原样保留，严禁翻译**。
- **普通注音成对剥离与安全合并**：RealLive 注音由前置开启标记（`rubyCommands` `role === "begin"`）与后置读音标记（`role === "end"`）成对组成。剥离普通读音时**必须成对删除两处指令**，严禁漏删开启标记；仅当相邻正文间仅含成对 Ruby 指令与 `@` 既读标记、且无外部跳转落点和其他演出指令（如着色 `0,3,100`）时，才可合并为单段连续译文区间，夹有其他演出指令时只删 Ruby 指令对并保留各自区间。
- **动态拼接语境与半角保护**：相邻文本间插有变量/数值输出指令（如战斗日志）的片段，保留前后上下文供审校调顺语序；保留可见 ASCII 数字与英文（如 `130cm`、快捷键与版本号），禁止暴力全角化。

# 翻译后检查

译文写入后，对**全部待写回条目（显式含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|隧道编码与字体覆盖|合并全部待写回 `Seen.txt`、`Gameexe.ini` 译文与保留项试跑 `tunnel.encode()`，校验槽位无溢出；用最终全字符集试跑 `verifyCalibratedTtf(..., { requiredChars })`|清除孤立非 BMP 字符或无意义变体选择符；`cmap` 缺字时更换完整覆盖源字体，禁止扭曲译文迁就缺字|
|引号、控制符与变量占位|检查待写回正文无裸 `"`、`\`、`\r`、`\n`；核对 `％Ａ`/`％Ｂ`、`%d`/`%s` 占位符数量顺序与原文一致；检查对白引号闭合|转义或转为全角引号 `”`；补齐遗漏的占位符与成对引号|
|说话人与注音残留|交叉核对全工程角色译名与 `#NAMAE` 显示名一致；扫描最终译文是否存在未清除的普通读音日文假名注音|统一分歧译名，清除残留日文注音|
|INI 引号与定长预算|核对 `Gameexe.ini` 全部目标值通过 SJIS 引号校验；若按可选轨修改了 EXE 静态串，断言编码字节长度严格 `<=` 原槽位；核对超长对白与 `#WINDOW.*.MOJI_CNT` 排版余量|收短超长译文，严禁静默截断|
|替换包继承防漂移|经 `files.replaces` 重建 `.generic` 后，按私有定位对替换前后全部条目译文做全量 diff|因同原文自动继承导致短标签或重名菜单漂移时，按原快照立即补回|

# 写回与验证

## 1. 独立重建与只读门禁

1. **双往返与独立重建**：封包前完成「零改动逐字节往返」与「代表真实中文译文往返」；正式交付**脱离 `work/`**，仅凭 `.generic` 冻结材料、`ws.fontsDirectory` 源字体（及可选本地 EXE）独立重建全部交付物。
2. **独立只读门禁**（直接读取落盘成品，不复用写回中间态）：
   - `verifySeenArchive(outSeen, origSeen, { expectedChangedIds })`：断言场景数、索引外尾块与未声明场景逐字节一致；
   - 对全部改动场景调用 `verifySceneBytecode(outScene, origScene, { secondaryKey, expectedEdits })`：断言全部跳转偏移、100 项入口表及非改动字节精确一致；
   - `verifyGameexeIni(outIni, origIni, { expectedChangedLines, allowAppendedLines })`：断言 SJIS 引号闭合、`#NAMAE` 键与语音参数零破坏；
   - `verifyCalibratedTtf(outFont, { requiredChars, ... })`：断言全表与整文件校验和、族名 `LGBaseFontRL`、三组垂直度量及 0 缺字。

## 2. 运行时兼容门禁

**静态回读与字节码二次扫描全绿，绝不代表免转区可启动，也不代表字体渲染正常。** 写回前**必须读取 [runtime-compat.md](references/runtime-compat.md)**，落实：

- 五层故障面覆盖（四重日区锁含 `VerQueryValueA` 与日文 `StandardName`、进程内编码统一、`REALLIVE.sav` 字体劫持免疫、垂直度量防剃头、外置 manifest `asInvoker`）；
- 32 位 `winmm.dll` 全量导出转发、4 组最小 IAT 挂钩与 `ziglang cc` 编译；
- 隔离副本无打扰截屏与实机验收协议。

## 3. 隔离副本实机核验

在独立隔离副本目录中（清 `Zone.Identifier`、不污原游戏与真实存档、确认无残留 `VisualArts_System2000_RealLive` 进程），于简体中文 Windows（`ACP = 936`、非日文时区、无 LE、普通权限）直接启动原主程序，收集以下 **4 项实机证据**：

1. **免转区直启**：确认无 `"This Game is Japan Only"`、`日本語版Windows判定` 时区拦截、UAC 阻断或退出码 `0` 静默退出。
2. **原生控件全简体**：核对主窗口标题、进入剧情后的动态章节副标题、`#SYSCOM` 右键/系统菜单及存读档确认弹窗均为完整简体中文，无乱码、无 `?`、无简繁混杂。
3. **双存档态正文与字体验图**：分别在**空存档**与（若存在）**含 `ＭＳ ゴシック` 的旧 `REALLIVE.sav` 副本**下启动，经 `ws.emitImage()` 亲眼验收开场对白、姓名框与选项——确认命中 `LGBaseFontRL`、无剃头、无切底、不发虚、无生僻字乱码、无日文 Ruby 假名残留。
4. **回包固化与清场**：实机排查发现的任何脚本、代理源码或校准参数修复，须经 `files.replaces`（`inheritance_mode: "inherit"`，并做继承 diff）固化回 `.generic` 后再脱离 `work/` 独立重建；交付目录绝不残留 `SAVEDATA/*.sav`、`.log` 或测试脚本。

两条红线：**严禁以静态回读或 `GetACP() == 932` 单点探针冒充实机通过**；未实测的界面、存档或分支须在交付说明中如实界定。

# 交付说明

每次交付都明确说明安装方式、配套关系与验证环境：

- 交付产物**按原游戏相对路径平铺**在译文根目录（除非用户明确要求，不套额外 `.zip`）；安装前先备份原游戏目录，将交付文件覆盖到原目录后直接双击原 `RealLive.exe`（或 `Start.exe`）运行。
- 明确强调 **`Seen.txt`、`Gameexe.ini`、`winmm.dll` 与校准字体 `LGBaseFont-RL.ttf` 共享同一套隧道映射，必须成套一起覆盖**，不可单独替换其中某一个文件，且**无需安装字体、无需挂载日语转区工具（LE/LR）**。
- 明确写出已验证的系统环境（如简体中文 Windows `ACP = 936` 免转区、北京时间、普通权限）。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|存在未处理的贴图文字（标题按钮/CG/立绘）、音视频或外置说明书|说明保持原文的图像/音视频范围及译后说明书的放置位置|
|未修改 `RealLive.exe` / `Start.exe` 内嵌设置对话框|说明「全屏设置」「字体设置」或启动器界面仍保留原文，不影响游戏正文、标题与右键系统菜单中文显示|
|存在玩家自由输入（如 `％Ａ`/`％Ｂ` 自定义主角名）|说明支持常见中文输入，极生僻字或超长输入超出动态槽位时建议保留默认名或使用常用字|
|采用无 DLL 降级方案|明示无法绕过 `v1.6+` 日区/时区/系统语言检查，需按要求配置运行环境与字体，且原生窗口标题或旧档可能受限|
|受环境限制未完成全流程通关或部分界面实机截图核验|如实区分「已实机截图确认」与「仅静态校验」的范围|
