---
name: reallive
description: 翻译、审校、分析、修改 RealLive 游戏前必须加载
---

内置解析器不识别 RealLive 游戏（且常把二进制 `Seen.txt` 误判为纯文本），游戏本体文本须经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 RealLive `v1.3`～`v1.6`（场景编译器 `10002` 与 `110002`、根目录与 `REALLIVEDATA/` 双布局），默认走「**SJIS 安全隧道 + 32 位 `winmm.dll` 代理（0 字节改主程序）+ 私有校准 `LGBaseFont-RL.ttf`**」路线。

跨代码页通用原则、32 位代理构建通则与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；RealLive 专属五层故障面、挂钩清单与实机验收细则按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型与防误判

盘点游戏根目录与 `REALLIVEDATA/`，**严禁凭文件名把 `Seen.txt` 当纯文本导入**，先用 `isSeenArchive()` 核验二进制归档头，再分类记录：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|场景脚本归档|根目录 `Seen.txt` 或 `REALLIVEDATA/Seen.txt`|用 `readSeenArchive()` 与 `parseSceneHeader()` 核验场景数、索引外尾块与编译器版本；`110002` 在解压后 `[256:513]` 含 16B 单作二次 XOR 密钥，用 `detectSecondaryKey()` 探测校验|
|游戏主配置|根目录或 `REALLIVEDATA/` 下的 `Gameexe.ini`（`CP932`）|用 `parseGameexeIni()` 核查 `#CAPTION`、`#SYSCOM.*`、`#KOEONOFF.*`、存读档提示、`#NAMAE` 姓名映射表及 `#WINDOW.*.MOJI_CNT` 排版上限|
|启动器配置|`REALLIVEDATA/Start.ini`（可选，伴随 `Start.exe`）|核查 `TITLE_NAME` 与 `SHORTCUT_NAME`（其余图标、程序名、手册路径保持原样）；检查 `Start.exe` 是否静态导入 `WINMM.dll`|
|主程序与清单|`RealLive.exe`、`Start.exe` 及外置 `.manifest`|检查 32 位 PE 导入表（确认导入 `WINMM.dll`，记录是否导入 `GetTimeZoneInformation`/`VerQueryValueA`）；检查外置 `.manifest` 是否含 `requireAdministrator`|
|外置说明与手册|根目录 `.txt`、`マニュアル/manual.htm` 等|纯 `.txt` 核验 `CP932` 解码后按内置文本独立导入；`.htm`/`.html` 按 `generic-package` 单独封装|
|媒体与色调曲线|`.g00`、`.pdt`、`.nwa`、`.ovk`、`.koe`、`.ogg`、`.mpg`、`.tcc`/`.tcr`|默认原样保留；仅用户要求重绘标题按钮等 `G00 Type 2` 贴图时单独处理，且含透明通道图块的透明标记必须置 `1`|

## 可译文本与内部身份边界

|来源类别|典型载体与定位|提取与排除原则|
|---|---|---|
|剧情对白与旁白|`scanSceneBytecode()` 的顶层 `dialogue` 段|连同 `【姓名键】` 分离语境后提取正文；排除 `ＳｅｅｎＥｎｄ`、`名無し` 系统哨兵与纯资源路径|
|分支选项、副标题与输入提示|`select(0,2,*)` `{ ... }` 内的 `choice`、`title` `(1,4,0)`、`inputPrompt` `(1,4,1313)`|均走同一套 SJIS 隧道；`strAssign` `(1,10,0)` 与 `gosubArg` `(0,1,16)` 常混含路径（如 `G00\`）与内部键，须按内容核实后再提取|
|注音（Ruby）|成对指令 `#\x00\x03\x78`（`argc=0, overload=1` 开启 + `argc=1, overload=0` 关闭）|普通读音注音提取时成对定位剥离；仅双关或异读保留结构并同步翻译|
|`Gameexe.ini` 界面文案|`#CAPTION`、`#SYSCOM.*`、`#KOEONOFF.*`、`#SAVE*`/`#LOAD*` 与 `#NAMAE` 第 2 段显示名|排除 `#REGNAME`、`#FOLDNAME.*`、`#SEEN_*`、`#NAME.*`、`#LOCALNAME.*`；`#NAMAE` 第 1 段键名与第 3 段语音参数元组严格只读|
|`RealLive.exe` / `Start.exe` 内置资源|`RT_MENU`、`RT_DIALOG` 与 `.rdata`/`.data` 硬编码串|默认不动 EXE；仅用户明确要求汉化设置窗或 `Start.exe` 时按独立可选轨处理，**严禁纳入 200+ 条 VisualArt's 内部调试菜单与调试窗体**|

# 导入准备

## 底层原语与自包含打包

所有确定性二进制读写、隧道编码、字体校准与 32 位代理脚手架一律复用零外部依赖模块，禁止手写第二套 XOR/LZ77、跳转重定位、SFNT 校验或 PE 导出转发逻辑。封包时通过 `ws.skillPath` 拷入 `work/pkg/`，仅使用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/encoding.mjs"), "work/pkg/encoding.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
await copyFile(ws.skillPath("reallive", "scripts/reallive.mjs"), "work/pkg/reallive.mjs");
```

模块导出分工：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./encoding.mjs`|`isSjisLeadByte`、`decodeCp932`、`encodeCp932`、`createSjisTunnel`|原生 `CP932` 直出，表外 BMP 字符优先分配 `0xF0..0xF7`、预留 `0xF8..0xF9` 供 DLL 动态输入；`exportTunnelCHeader()` 生成与 `lg_proxy_core.h` 配套的静态表头|
|`./font.mjs`|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|从只读 `ws.fontsDirectory/LGBaseFont-Regular.ttf` 现场生成独立族名 `LGBaseFontRL` 校准副本并校验全表与 `cmap` 0 缺字|
|`./proxy-dll.mjs`|`buildProxyScaffold`、`ZIG_CC_X86_BASE_ARGS`|解析 `SysWOW64\winmm.dll` 全量导出表，一键产出 `.def`、转发跳板 `.c` 与通用 `lg_proxy_core.h`|
|`./reallive.mjs`<br>`Seen.txt` 与场景|`isSeenArchive`、`readSeenArchive`、`writeSeenArchive`、`verifySeenArchive`、`parseSceneHeader`、`decompressScene`、`compressScene`、`detectSecondaryKey`|保留 `80,000 B` 索引表后尾块；支持 `v10002` 与 `v110002`；`compressScene` 默认轻量 LZ77（可传 `{ compress: false }` 退回无压缩）；未声明场景零改动|
|`./reallive.mjs`<br>字节码与 INI|`scanSceneBytecode`、`formatDialogueBytes`、`patchSceneBytecode`、`verifySceneBytecode`、`parseGameexeIni`、`patchGameexeIni`、`verifyGameexeIni`|覆盖 `type=0, mod∈{1,5,6}` 全跳转族（规避 `goto/gosub` 首字节 `0x28` 误判）、`select` 选项块与成对 `rubyCommands`，重定位全部跳转与 `52..452` 100 项入口表；锁定 `#NAMAE` 键名与语音参数段只读|

## 分包与底稿硬约束

- **共享隧道合入单核心包**：共用同一 SJIS 隧道表的 `Seen.txt`、`Gameexe.ini`、同轨 `Start.ini` 及代理钩子源码 `hooks.c` 封装进**单个扁平 `.generic` 包**，确保脚本、配置与代理表永不失步。
- **严禁大字体或原版 EXE 入包**：绝不把 21 MB `LGBaseFont-*.ttf` 或完整原版 `RealLive.exe`/`Start.exe` 塞入 `.generic`；写回时从只读 `ws.fontsDirectory` 现场校准生成 `LGBaseFont-RL.ttf`，可选 EXE 修改将原路径记入工程知识「本地路径」并校验 SHA-256。
- **外置说明独立处理**：外置 `.txt` 走内置文本导入，`.htm`/`.html` 手册单独封包。

# 原稿与条目

- **结构化私有定位**：场景条目记录 `(sceneId, start, end, kind, nameKey?, rubyMerged?)`；`Gameexe.ini` 记录 `(lineIndex, quoteIndex, key)`；`Start.ini` 记录键名。严禁靠「含日文正则」自举回读。
- **说话人键与 `#NAMAE` 分流**：
  - `【姓名键】` 在字节码中必须留在正文引号之外（写回统一经 `formatDialogueBytes(bodyBytes, nameKey)` 组装）。
  - 存在 `#NAMAE` 时保持第 1 段键名与第 3 段语音元组不动，仅译第 2 段显示名；未注册的 `【姓名键】` 可经 `patchGameexeIni(..., { appendNamae })` 追加。
  - 不存在 `#NAMAE` 且角色键不绑语音/立绘索引时，直接以隧道编码写回显示名。
  - 全角 `％Ａ`、`％Ｂ` 是玩家自定义主角名变量，**必须原样保留**。
- **普通注音成对剥离**：剥离普通读音时必须成对删除 `rubyCommands` 的 `begin` 与 `end` 指令；仅当相邻正文间不含外部跳转落点和其他演出指令（如着色 `0,3,100`）时才合并为连续区间。
- **半角保护与拼接语境**：相邻文本间插有变量输出指令时保留前后上下文调顺语序；保留可见 ASCII 数字与英文（如 `130cm`、版本号），禁止暴力全角化。

# 翻译后检查

译文写入后，对**全部待写回条目（含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|隧道编码与字体覆盖|用全部待写回 `Seen.txt`、`Gameexe.ini` 与保留项试跑 `tunnel.encode()` 确认槽位无溢出；用全字符集试跑 `verifyCalibratedTtf(..., { familyName: "LGBaseFontRL", requiredChars })`|清除非 BMP 或孤立变体选择符；`cmap` 0 缺字校验不通过时更换完整源字体，禁止扭曲译文|
|引号、控制符与变量占位|检查正文无裸 `"`、`\`、`\r`、`\n`；核对 `％Ａ`/`％Ｂ`、`%d`/`%s` 数量顺序一致及引号闭合|转义或改为全角引号 `”`，补齐遗漏占位符|
|说话人与注音残留|交叉核对角色译名与 `#NAMAE` 一致；扫描译文无残留普通读音假名注音|统一分歧译名，清除残留假名注音|
|INI 引号与定长预算|核对 `Gameexe.ini` 全量通过 SJIS 引号校验；若按可选轨修改 EXE 静态串，断言编码字节长度严格 `<=` 原槽位；核对长台词与 `#WINDOW.*.MOJI_CNT` 余量|收短超长译文，严禁静默截断|
|替换包继承防漂移|经 `files.replaces` 重建 `.generic` 后按私有定位做全量译文 diff|修复同原文自动继承引发的短标签/重名漂移|

# 写回与验证

## 1. 独立重建与只读门禁

1. **双往返与独立重建**：封包前完成零改动逐字节往返与真实中文样例往返；正式交付脱离 `work/`，仅凭 `.generic` 冻结材料与 `ws.fontsDirectory` 源字体独立生成全部成品。
2. **独立只读门禁**（直接读取落盘产物，不复用写回中间态）：
   - `verifySeenArchive(outSeen, origSeen, { expectedChangedIds })`：断言场景数、索引外尾块与未声明场景逐字节一致；
   - `verifySceneBytecode(outScene, origScene, { secondaryKey, expectedEdits })`：断言跳转偏移、100 项入口表与非改动字节精确一致；
   - `verifyGameexeIni(outIni, origIni, { expectedChangedLines, allowAppendedLines })`：断言 SJIS 引号闭合、`#NAMAE` 键与语音参数零破坏；
   - `verifyCalibratedTtf(outFont, { familyName: "LGBaseFontRL", requiredChars })`：断言校验和、族名、垂直度量与 0 缺字。

## 2. 运行时兼容门禁与隔离副本实机核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，落实五层故障面挂钩与 `winmm.dll` 编译。

在独立隔离副本目录（清 `Zone.Identifier`、结束残留 `VisualArts_System2000_RealLive` 实例）于简体中文 Windows（`ACP = 936`、非日文时区、无 LE、普通权限）直接启动原主程序，收集 **4 项实机证据**：

1. **免转区直启**：无 `"This Game is Japan Only"`、`日本語版Windows判定` 时区拦截、UAC 阻塞或退出码 `0` 静默退出；
2. **原生控件全简体**：主窗标题、剧情动态副标题、`#SYSCOM` 右键/系统菜单与存读档弹窗均无乱码、无 `?`；
3. **双存档态实机验图**：分别以**空存档**和**含 `ＭＳ ゴシック` 的旧 `REALLIVE.sav` 副本**启动，经 `ws.emitImage()` 检查对白、姓名框与选项——命中 `LGBaseFontRL`、无剃头/切底、无生僻字乱码、无残留日文注音；
4. **回包固化与清场**：实机修复须经 `files.replaces`（`inheritance_mode: "inherit"`）固化回 `.generic` 后脱离 `work/` 重建；严禁交付测试存档、日志或探针。

# 交付说明

每次交付都明确说明安装方式、配套关系与验证环境：

- 交付产物**按原游戏相对路径平铺**在译文根目录；安装前先备份原游戏目录，覆盖后直接双击原 `RealLive.exe`（或 `Start.exe`）运行。
- 明确强调 **`Seen.txt`、`Gameexe.ini`、`winmm.dll` 与校准字体 `LGBaseFont-RL.ttf` 共享同一套隧道映射，必须成套覆盖**，**无需安装字体、无需挂载日语转区（LE/LR）**。
- 明确写出已验证系统环境（如简体中文 Windows `ACP = 936` 免转区、非日文时区、普通权限）。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|存在未处理的贴图文字（标题按钮/CG/立绘）、音视频或外置说明|说明保持原文的范围及译后说明放置位置|
|未修改 `RealLive.exe` / `Start.exe` 内嵌设置对话框|说明「全屏设置」「字体设置」或启动器窗体保留原文，不影响正文、标题与右键系统菜单中文显示|
|存在玩家自由输入（`％Ａ`/`％Ｂ` 主角名）|说明支持常见中文输入，极生僻字或超长输入超出动态槽时建议使用常用字|
|采用无 DLL 降级方案|明示无法绕过 `v1.6+` 时区与 `VerQueryValueA` 检查，需自行配置运行环境与字体，且原生标题与旧档受限|
|受环境限制未完成全流程或部分界面实机核验|如实区分已实机截图确认与仅静态校验的范围|
