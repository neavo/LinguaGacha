---
name: kirikiri
description: 翻译、审校、分析、修改吉里吉里（Kirikiri、KAG、TJS）游戏前必须加载
---

内置解析器不识别吉里吉里游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 Kirikiri2（32 位）、Kirikiri Z（32/64 位）及四类载体（独立 `.xp3`、EXE 内嵌 `.xp3`、散装 `data/`、商业 `PSB` v3 + `TJS2100` + `FEFE01`），默认走「**原生免转区编码 + 扁平 `patch.xp3` + 从 `ws.fontsDirectory` 现场校准生成的 `LGBaseFont-KR.ttf`（零 Hook 私有加载）**」路线。

跨代码页通用原则、应用字体铁律与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；吉里吉里专属跨代编码矩阵、三档私有字体加载与赋值铁律、补丁挂载排雷、原生探针协议及 TJS2 暗雷按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型、PE 架构与编码探测

盘点游戏根目录、插件目录与归档索引，**禁止凭目录外观、发行年份或扩展名猜测封包形态与脚本编码**：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|独立单/多 `.xp3`|根目录 `data.xp3`、`scenario.xp3`、`patch*.xp3`|用 `readXp3()` 解析目录（大包传同步随机读取器）；`infoFlags = 0x80000000` 与 `$$$` 仅是保护标记，仅在实读解压或 Adler-32 失败时判定加密；无法解密如实披露|
|EXE 内嵌 `.xp3`|无 `data.xp3` 但主 `.exe` 达数十至数百 MB|用 `findXp3Offset()` 扫描主 `.exe` 只读提取，**严禁改写原 `.exe`**，改走外部 `patch.xp3`|
|散装 `data/` 目录|无 `.xp3`，含 `data/startup.tjs`、`data/system/`|走散装覆盖路线，追踪生效加载链并剪枝开发残留模板|
|`.sig` 与商业构建|含 `*.xp3.sig`/`*.exe.sig`/`plugin/*.sig`（RSA-PSS-SHA256），或 `psbfile.dll`/`PackinOne.dll`/`KAGParserEx.dll`|存在 `.sig` 时**严禁改写已签名的原 `data.xp3`/EXE/DLL**，改走外部 `patch.xp3`；`scn/*.ks.scn` 按 `PSB` v3 处理|
|主程序架构与字体环境|主 `.exe`（32/64 位）、`plugin/`、`plugin64/` 或 `data.xp3` 内成员|记录 PE 架构，确认是否存在 `addFont.dll`、`PackinOne.dll`、`font/embfontlist.tjs`、`.tft` 预渲染字库及随附 `savedata/*sc.ksd`|
|外置说明与手册|根目录 `.txt`、`.html`（常与游戏脚本编码不同）|纯 `.txt` 经 `detectKirikiriText()` 核验后按内置文本导入；`.html` 单独封装|
|媒体与存档配置|`.png`/`.tlg`/`.ogg`/`.avi`/`.pimg`/`.asd`、`.cf`|媒体原样保留；读 `.cf` 确认存档目录 `datapath`|

对全部候选脚本调用 `detectKirikiriText()` 统计载体分布：`cp932`、`utf8`、`utf8-bom`、`utf16le-bom`、`fefe01`、`tjs2100`、`psb` 与 `binary`。

## 启动加载链追踪与死代码剪枝

沿未注释的真实执行链定位生效脚本：**`startup.tjs` → `system/Initialize.tjs` → `system/*.tjs` → `Override.tjs` → `first.ks` → 递归有效 `[call]`/`[jump]`/`KAGLoadScript`/`Scripts.execStorage`**，重点核实 4 项：

1. **`Storages.addAutoPath()` 覆盖顺序**：后注册覆盖先注册，同名脚本以最终生效者为准。
2. **`patch.xp3` 挂载范围**：核查 `useArchiveIfExists("patch.xp3")` 仅挂根目录还是含子目录，排查显式 `archive.xp3>file` 绕过补丁的调用。
3. **补丁挂载前窗口**：`startup.tjs` 与 `Initialize.tjs` 先于 `patch.xp3` 执行，确认其后实际执行的挂载点（如 `Config.tjs`、`AfterInit2.tjs`、`addAfterInitCallback`）。
4. **死模板剪枝**：排除 `Config.tjs` 中 `visible = false` 的隐藏菜单、被 `;`/`//`/`/* ... */` 注释掉的死块（**特例：`Config.tjs` 行首 `;` 是配置语句语法，非注释**）以及框架样例模板（`sample_*.ks`、`Config.~new`、`Menus-org.tjs` 等）。

## 可译文本与内部身份边界

按本作 KAG/TJS 方言解析标签、引号嵌套与转义，**严禁对整行做正则替换**：

|文本类别|典型载体|提取与保护原则|
|---|---|---|
|剧情正文、旁白与选项|`.ks` 正文、`[ch text="..."]`、`[link]`、`PSB` `scenes[].texts`/`selects`|连同说话人与行内控制符提取；不动 `storage`/`target`/`exp`/标签名/条件表达式|
|章节与存档显示名|`*label\|显示名`、`PSB` `scenes[].title`|只提 `\|` 右侧显示名，保留 `*label` 跳转键|
|角色显示名|独占/同行 `【角色】`、角色宏属性、`PSB` 语言槽显示名位|兼作语音/立绘查找键时保留原键，仅改显示通道|
|界面、菜单与弹窗|`Config.tjs`（`System.title`）、`Menus.tjs`、`MainWindow.tjs`、`HistoryLayer.tjs`、`YesNoDialog.tjs`、自定义 `.tjs`/`TJS2100`|剥离快捷键 `(&X)`、`\tShift+F*`、过滤器 `(*.ext)` 后仅提取可见文本|

一律排除：`MainWindow.tjs` `getBookMarkPageName()` 返回的 `"(未設定)"`（常被硬编码判空槽，仅译菜单 `item.caption`）、`Config.tjs` 的 `dataName`/`saveDataID`、`wwFollowing*` 禁则、图层 `.name`、TJS 状态键、`PSB` `lines`/`nexts`/`label`、开发诊断（`dm`/`Debug.notice`/`throw`）与底层引擎库。

# 导入准备

## 底层原语与自包含打包

全部确定性 XP3 读写、脚本编码、`PSB` v3 / `TJS2100` 编解码与 TTF 度量校准一律复用零外部依赖模块（彼此互不 `import`，按需拷贝进 `work/pkg/`）：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("kirikiri", "scripts/kirikiri.mjs"), "work/pkg/kirikiri.mjs");
// 仅含 PSB v3 (.ks.scn) 或 TJS2100 字节码时一并复制：
// await copyFile(ws.skillPath("kirikiri", "scripts/psb.mjs"), "work/pkg/psb.mjs");
```

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./font.mjs`|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|从只读 `ws.fontsDirectory/LGBaseFont-Regular.ttf` 现场生成独立族名 `LGBaseFontKR` 校准副本（老构建可选 `stripColr: true`）并校验全表、三组度量与 `cmap` 0 缺字|
|`./kirikiri.mjs`<br>XP3 与编码|`findXp3Offset`、`isXp3`、`readXp3`、`findXp3Entry`、`readXp3Entry`、`adler32`、`buildXp3`、`writeXp3`、`verifyXp3`、`detectKirikiriText`、`decodeKirikiriText`、`encodeKirikiriText`|大包与大 EXE 传同步读取器；`buildXp3(..., { flatten: true })` 扁平化为小写纯文件名并拦重名；`writeXp3` 仅重封独立 XP3（禁 EXE 内嵌包）；`cp932` 仅读不写|
|`./psb.mjs`|`isPsb`、`readPsb`、`psbToPlain`、`writePsb`、`verifyPsb`、`isTjs2100`、`readTjs2100Strings`、`writeTjs2100Strings`、`verifyTjs2100`|`writePsb` 按标量路径增量重建保留未改字节；`writeTjs2100Strings` 仅重写字符串常量池，断言 `OBJS` 零污染|

## 写回路线与分包约束

|写回路线|适用条件|冻结材料与产出形态|
|---|---|---|
|**路线 A：扁平 `patch.xp3`**（默认首选）|独立 `.xp3`、EXE 内嵌 `.xp3` 或带 `.sig` 商业包，须改脚本均可在 `patch.xp3` 挂载后覆盖|冻结受影响成员（Kirikiri2 免转区一并冻结运行链全部 `cp932` 脚本以全量转 `utf16le-bom`）；经 `buildXp3(..., { flatten: true })` 输出根目录 `patch.xp3`|
|**路线 B：重封受影响 XP3**|仅当必改补丁前执行的 `startup.tjs`/`Initialize.tjs` 或硬编码 `archive.xp3>file` 且无 `.sig` 限制时启用|仅冻结受影响脚本，原大包记入工程知识「本地路径」；经 `writeXp3()` 仅重封脚本包，绝不碰纯媒体大包|
|**路线 C：散装目录覆盖**|无 `.xp3` 的散装 `data/` 形态|冻结整条运行链全部脚本，按原相对路径输出松散文件|

- **强耦合脚本合并单包**：共享启动链、转码链与字体配置的运行时脚本合入**单个扁平 `.generic` 包**。
- **严禁大主包与共享字体入包**：绝不把数十至数百 MB 原主包或 `LGBaseFont-*.ttf` 塞进 `.generic`；若编译了 `lgfont.tpm`，同步固化 `lgfont.c` 与 `lgfont.def`。

# 原稿与条目

- **结构化定位与计数断言**：私有定位保存成员路径 + 字符偏移/行号或 `PSB` 路径数组；提取脚本断言「提取段数 == 源脚本目标句段总数」，严禁靠「含日文正则」自举回读。
- **说话人与 `PSB` 文本槽**：`PSB` `scenes[].texts[j]` 中 `t[0]` 为只读身份键、`t[1][k]` 为 3 元组 `[displayName, rawText, plainLen]` 或 5 元组 `[displayName, rawText, plainLen, readingText, plainText]`——改显示名写 `u[0]`，改正文写 `u[1]` 并同步更新 `u[2]`（5 元组同步更新 `u[3]`/`u[4]`）。
- **语义占位符、注音与多行保真**：严禁使用 `[0]`/`[1]` 无语义编号替代 KAG 标签；剥离普通读音振假名合句，仅双关/异读保留并同步翻译；保留 `[r]`/`[l]` 的 `\n` 折行坐标，严禁合行后盲切；仅对重复 `*label|章节名`、重复 UI 槽与相同系统提示按 `kind + 原文` 合并共享 `loc[]` 去重；TJS 跨行拼接与 `${...}`/`[emb]` 记录完整表达式上下文；KAG3 系统词 `栞` 译为「存档」。

# 翻译后检查

译文写入后，对**全部待写回条目（显式含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|KAG 语法与控制符|检查占位符数量顺序一致、正文无未转义可见 `[` 与非法行首 `;*@`、属性引号闭合|可见 `[` 自动转 `[[`，避开非法行首符，校验失败直接抛错|
|TJS 字面量与拼接|检查无未转义引号/反斜杠、作为 TJS 字典键的译文非空串 `""`；回放多段拼接整句|修复转义与非法空键，修齐拼接语序|
|说话人、注音与 `PSB` 同步|核对角色译名一致、无残留日文假名注音、`PSB` `u[2]` 与 5 元组同步|统一分歧译名，清除残留假名并重算长度|
|跨代编码与字体覆盖|Kirikiri2 核对运行链全量 `cp932` 转 `utf16le-bom`；Kirikiri Z 保持原生编码（禁盲转 `utf16le-bom`）；核对 `LGBaseFont-KR.ttf` `cmap` 0 缺字|修正不可编码字符，确保 0 缺字|
|版式对齐与外置说明|抽查手工空格对齐菜单并统计最长行；核对外置 `.txt`（`utf8-bom` + CRLF）与 `.html`（`charset=utf-8`）|收短超长译文，补齐外置文档编码声明|

# 写回与验证

## 1. 独立重建与只读门禁

封包前完成零改动逐字节往返与代表译文往返；正式交付脱离 `work/`，仅凭 `.generic` 冻结材料与 `ws.fontsDirectory` 源字体独立生成全部成品，直接读取落盘产物校验：

- **路线 A / B**：`verifyXp3()`（路线 A 传 `{ requireFlatNames: true }`，路线 B 对照原包声明变更）；商业包逐个调用 `verifyPsb()` 与 `verifyTjs2100()`；
- **校准字体**：`verifyCalibratedTtf(fontBuf, { familyName: "LGBaseFontKR", requiredChars, ... })` 核对全表校验和、独立族名、三组度量与 0 缺字（存在玩家自由输入时禁子集化）。

## 2. 运行时兼容门禁与隔离副本实机核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，落实三档私有字体加载、单族名赋值、三道生效排雷与补丁拓扑检查。

在独立隔离副本目录（免转区、保留原日文 EXE 名，按原生探针协议隔离 `datapath`）收集 **4 项实机证据**：① `Storages.getPlacedPath()` 断言补丁成员 100% 命中；② `KAGParser` / `PSBFile` 全量读回零报错且 `krkr.console.log` 零新增异常；③ 在**空存档**与（如有）**旧存档副本**双态下断言真实消息层命中 `LGBaseFontKR`（含 `resetFont()` 后复核）且最宽行不超框；④ 直接截游戏真实窗口/消息层经 `ws.emitImage()` 肉眼确认无阴阳字、无剃脚/裁顶、无 `.tft` 劫持、非伪粗体（严禁新建独立 `Window`/`Layer` 冒充真机验收）。实机修复须经 `files.replaces` 回包固化后再独立重建。

# 交付说明

每次交付都明确说明安装方式与随附字体关系：

- 交付产物按原相对路径平铺；备份原目录后覆盖合并，直接双击原主程序免转区运行。
- 说明随附校准字体 `LGBaseFont-KR.ttf`（及按需附带的 `plugin64/lgfont.tpm` 或 `plugin/lgfont.tpm`）必须按相对路径同级放置，**无需安装系统字体**；误删字体文件时自动回退至系统字体。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|存在无法解密的加密 `.xp3`|其中文字保持原文，需对应解密插件或方法处理|
|存在 `.sig` 且采用 `patch.xp3` 路线|勿覆盖原 `data.xp3`/主程序或删 `.sig`；卸载只需移除 `patch.xp3`、随附字体与按需附带的 `lgfont.tpm`|
|原目录存在旧存档（`*sc.ksd`）|未改写用户旧存档；运行期已自动切换旧档字体，但非日区生成的乱码旧档建议开新档体验|
|原生 Win32 顶部菜单或弹窗含译文|在目标语言系统下直接运行即可；其他系统区域下原生系统控件可能受代码页影响|
|存在未处理的贴图文字、音视频或外置说明|说明保持原文范围及译后说明位置|
|受环境限制未完成全部界面实机核验|如实区分已实机截屏/探针确认与仅静态校验的范围|
