---
name: kirikiri
description: 翻译、审校、分析、修改吉里吉里（Kirikiri、KAG、TJS）游戏前必须加载
---

内置解析器不识别吉里吉里游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 Kirikiri2（32 位）、Kirikiri Z（32/64 位）及四类载体（独立 `.xp3`、EXE 内嵌 `.xp3`、散装 `data/`、商业 `PSB` v3 + `TJS2100` + `FEFE01`），默认走「免转区编码 + 扁平 `patch.xp3` + 从 `ws.fontsDirectory` 校准生成的 `LGBaseFont` 副本」路线。

跨代免转区编码、三档免安装私有字体加载与赋值、字体生效排雷、补丁挂载拓扑、原生探针截屏协议及 TJS2 语法暗雷按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型、PE 架构与编码探测

先盘点游戏根目录、插件目录与归档索引。**禁止凭目录外观、发行年份或扩展名猜测封包形态与脚本编码**：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|独立单/多 `.xp3`|根目录 `data.xp3`、`scenario.xp3`、`patch*.xp3` 等|用 `readXp3()` 解析目录（大包传同步随机读取器，不整包入内存）；`infoFlags = 0x80000000` 与 `$$$` 诱饵仅是保护标记，仅在实读成员解压或 Adler-32 失败时判定加密；无法解密时如实向用户说明、不猜测格式|
|EXE 内嵌 `.xp3`|无 `data.xp3` 但主 `.exe` 达数十至数百 MB|用 `findXp3Offset()` 扫描主 `.exe`；确认后只读提取底稿，**严禁改写原 `.exe`**，改走外部 `patch.xp3` 覆盖|
|散装 `data/` 目录|无 `.xp3`，含 `data/startup.tjs`、`data/system/`、`.krkrproj`|走散装覆盖路线，重点追踪生效加载链并剪枝开发期残留模板|
|`.sig` 与商业构建|含 `*.xp3.sig`、`*.exe.sig`、`plugin/*.sig`（RSA-PSS-SHA256），或 `psbfile.dll`、`PackinOne.dll`、`KAGParserEx.dll`|存在 `.sig` 时**严禁改写已签名的原 `data.xp3`/EXE/DLL**，改走外部 `patch.xp3`；见 `scn/*.ks.scn` 按 `PSB` v3 剧本处理|
|主程序架构与字体环境|主 `.exe`（32/64 位）、`plugin/`、`plugin64/` 或 `data.xp3` 内成员|记录主程序 PE 架构，确认是否存在 `addFont.dll`、`PackinOne.dll`、`font/embfontlist.tjs`、`.tft` 预渲染字库及随附 `savedata/*sc.ksd`|
|外置说明与手册|根目录 `.txt`、`.html`（常与游戏脚本编码不同）|纯 `.txt` 经 `detectKirikiriText()` 核验解码后按内置文本独立导入；`.html` 按 `generic-package` 单独封装，不并入游戏本体包|
|媒体与存档配置|`.png`/`.jpg`/`.tlg`/`.ogg`/`.wav`/`.avi`/`.pimg`/`.asd`、`.cf`|媒体默认原样保留，不提取图内文字与音视频；读取 `.cf` 确认存档目录 `datapath`|

对全部候选脚本调用 `detectKirikiriText()` 统计真实载体分布：`cp932`、`utf8`（无 BOM）、`utf8-bom`、`utf16le-bom`、`fefe01`、`tjs2100`、`psb` 与 `binary`。

## 启动加载链追踪与死代码剪枝

沿未注释的真实执行链定位生效脚本：**`startup.tjs` → `system/Initialize.tjs` → `system/*.tjs` → `Override.tjs` → `first.ks` → 递归有效 `[call]` / `[jump]` / `KAGLoadScript` / `Scripts.execStorage`**。

读取 `system/Initialize.tjs` 与核心配置时核实以下 4 项：

1. **`Storages.addAutoPath()` 覆盖顺序**：后注册路径覆盖先注册路径（如 `scenario/override.tjs` 覆盖 `others/override.tjs`），同名脚本只以最终生效者为准。
2. **`patch.xp3` 挂载范围**：核查 `useArchiveIfExists("patch.xp3")` 仅挂根目录 `patch.xp3>` 还是含子目录，并排查是否存在显式 `archive.xp3>file` 绕过补丁的调用。
3. **补丁挂载前窗口**：`startup.tjs` 与 `system/Initialize.tjs` 先于 `patch.xp3` 执行，无法靠 `patch.xp3` 覆盖；确认其后实际执行的挂载点（如 `Config.tjs`、`AfterInit2.tjs` 或 `addAfterInitCallback`）用于运行时初始化。
4. **开关、注释与死模板剪枝**：排除以下不会生效的内容：
   - `Config.tjs` 中 `visible = false` 的隐藏原生菜单项；
   - `;`、`//`、`/* ... */` 注释掉的调用与废弃配置块（**特例：`Config.tjs` 行首 `;` 是配置语句语法，非注释**，但其 `//` 与 `/* ... */` 块注释内仍是死代码）；
   - `AllPluginOne` / `KKDE` / KAG 框架模板与占位残留（如 `sample_*.ks`、`pluginsample.ks`、被注释的 `LoadMacros.ks` / `scene_init.ks` / `sound_init.ks`、`Config.~new`、`Menus-org.tjs`、目录说明或素材备忘 `.txt`）。

## 可译文本与内部身份边界

同一游戏常混用 KAG 正文、宏属性与 TJS 字符串（如 KAG 属性引号内再嵌一层 TJS 字符串）。提取须按该游戏方言解析标签、引号嵌套、转义与注释，**严禁对整行做正则替换**。

|文本类别|典型载体|提取与保护原则|
|---|---|---|
|剧情正文、旁白与选项|`.ks` 正文、`[ch text="..."]`、`[link]`、`PSB` `scenes[].texts` / `selects`|连同说话人与行内控制符按完整语境提取；绝不改动 `storage`、`target`、`exp`、标签名与条件表达式|
|章节与存档显示名|`*label\|显示名`、`PSB` `scenes[].title`|只提取 `\|` 右侧显示名，严格保留 `*label` 跳转键|
|角色显示名|独占/同行 `【角色】`、角色宏属性（如 `[name_on text="..."]`）、`PSB` 语言槽显示名位|先核对是否兼作语音/立绘查找键：兼作查找键时保留原键，仅改显示通道（宏新增显示参数，或仅改 `PSB` 语言槽显示名位）|
|界面、菜单与弹窗|`Config.tjs`（`System.title`）、`Menus.tjs`、`MainWindow.tjs`、`HistoryLayer.tjs`、`YesNoDialog.tjs`、自定义 `.tjs` / `TJS2100`|先核对消费点，剥离快捷键 `(&X)`、`\tShift+F*`、过滤器 `(*.ext)` 与首尾 `\n` 后仅提取可见文本|

以下内部身份、引擎库与开发诊断一律排除：

- `MainWindow.tjs` 中 `getBookMarkPageName()` 的返回值 `"(未設定)"`：常被 `.ks` 与存档插件硬编码判空槽，仅允许翻译菜单展示的 `item.caption`；
- `Config.tjs` 的 `dataName` 与 `saveDataID`、`MessageLayer.tjs` / `HistoryLayer.tjs` 行头禁则 `wwFollowing*`、图层 `.name`、TJS 状态/滤镜字典键、`PSB` `lines` / `nexts` / `label` 与角色身份键；
- 开发诊断（`dm(...)`、`Debug.notice(...)`、`throw new Exception(...)`）与纯底层引擎库（`Utils.tjs`、`DefaultMover.tjs` 等）。

# 导入准备

## 底层原语与自包含打包

全部确定性 XP3 读写、编码与混淆转换、TTF 校准校验、`PSB` v3 与 `TJS2100` 编解码一律复用本技能的两份零外部依赖 ESM 模块（**两文件互不 `import`**，禁止手写第二套 XP3 索引、Adler-32、PSB 重建或 SFNT 校验和逻辑）：

- [scripts/kirikiri.mjs](scripts/kirikiri.mjs)：全部吉里吉里游戏必用。
- [scripts/psb.mjs](scripts/psb.mjs)：仅含 `PSB` v3（`.ks.scn`）或 `TJS2100` 字节码的作品按需拷贝。

通过 `ws.skillPath` 将所需模块拷入 `work/pkg/`，封装进 `.generic` 时随写回脚本同目录存放，仅使用相对导入 `./kirikiri.mjs`（按需 `./psb.mjs`）：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("kirikiri", "scripts/kirikiri.mjs"), "work/pkg/kirikiri.mjs");
// 仅含 PSB v3 (.ks.scn) 或 TJS2100 字节码时一并复制：
await copyFile(ws.skillPath("kirikiri", "scripts/psb.mjs"), "work/pkg/psb.mjs");
```

两模块导出分工与硬约束如下：

|模块与阶段|导出接口|用途与硬约束|
|---|---|---|
|`kirikiri.mjs`<br>XP3 读取|`findXp3Offset`、`isXp3`、`readXp3`、`findXp3Entry`、`readXp3Entry`、`adler32`|兼容 `Buffer` 与同步随机读取器 `{ size, read(off, len) }`（大包与大 EXE 按偏移读取不整包入内存）；支持 v1/v2 链式头、多段 `segm`、`time` 块，强验 Adler-32 识别加密|
|`kirikiri.mjs`<br>XP3 写回|`buildXp3`、`writeXp3`|`buildXp3(entries, { flatten })` 构建补丁（`flatten: true` 扁平为小写纯文件名并拦截重名）；`writeXp3(archive, replacements)` 仅重封独立 XP3（禁止 EXE 内嵌包），零改动逐字节往返，未改成员透传原段|
|`kirikiri.mjs`<br>XP3 校验|`verifyXp3`|`verifyXp3(out, orig?, { requireFlatNames, expectedChangedNames, expectedAddedNames, expectedDeletedNames })` 对照原包时允许沿用原共享段，拦截新增重叠与未声明成员或元数据变化|
|`kirikiri.mjs`<br>脚本编码|`detectKirikiriText`、`decodeKirikiriText`、`encodeKirikiriText`|识别 `utf16le-bom`、`utf8`、`utf8-bom`、`cp932`、`fefe01`、`psb`、`tjs2100` 与 `binary`；`cp932` 仅供读取，写回支持其余 4 种文本格式；`psb` / `tjs2100` 交由 `psb.mjs`|
|`kirikiri.mjs`<br>TTF 校准|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|从只读源字体生成独立副本（默认 `familyName: "LGBaseFontKR"`、`ascentRatio: 0.86`、`descentRatio: 0.14`、`lineGap: 0`，可选 `stripColr: true` 剥离 `COLR`/`CPAL`）；`verifyCalibratedTtf(buf, expected?)` 核对全表与整文件校验和、族名与三组度量（自定义校准须对称传入相同选项），传 `requiredChars` 查 `cmap` 0 缺字|
|`psb.mjs`<br>`PSB` v3|`isPsb`、`readPsb`、`psbToPlain`、`writePsb`、`verifyPsb`|`psbToPlain(parsed.root)` 提取纯 JS 树；`writePsb(parsed, mutations)` 按标量路径 `[{ path, value }]` 增量重建，保留未改标量原类型与原字节；`verifyPsb(out, orig?, { expectedChanges })` 校验整树与资源区，失败定位首处差异路径|
|`psb.mjs`<br>`TJS2100`|`isTjs2100`、`readTjs2100Strings`、`writeTjs2100Strings`、`verifyTjs2100`|校验 `DATA` 与 `OBJS` 精确边界；`writeTjs2100Strings(buf, string[] \| Map)` 按索引重写字符串常量池；`verifyTjs2100(out, orig?, { expectedChangedIndices })` 断言表外常量与 `OBJS` 零污染，省略声明时要求全部字符串不变|

## 写回路线决策与分包约束

导入前选定以下三条路线之一，记入工程知识与包内定位说明：

|写回路线|适用条件|冻结材料与产出形态|
|---|---|---|
|**路线 A：扁平 `patch.xp3`**（默认首选）|独立 `.xp3`、EXE 内嵌 `.xp3` 或带 `.sig` 商业包，且须改脚本均可在 `patch.xp3` 挂载后覆盖|仅冻结受影响成员底稿（Kirikiri2 免转区一并冻结运行链全部 `cp932` 脚本以全量转 `utf16le-bom`）与成员审计清单；经 `buildXp3(..., { flatten: true })` 输出根目录 `patch.xp3`|
|**路线 B：重封受影响 XP3**|仅当必改补丁前执行的 `startup.tjs` / `Initialize.tjs`，或调用方硬编码 `archive.xp3>file` 且无 `.sig` 限制时启用|仅冻结受影响脚本底稿与审计清单，原大包路径记入工程知识「本地路径」；经 `writeXp3()` 仅重封受影响脚本包，**绝不碰纯媒体大包**|
|**路线 C：散装目录覆盖**|无 `.xp3` 的散装 `data/` 形态|冻结整条运行加载链的全部脚本原稿（含无译文但须转码者），按原相对路径输出松散文件|

两项分包与底稿硬约束：

- **强耦合脚本合并单包**：共享同一启动链、转码链与字体配置的运行时脚本封装进**单个** `.generic` 包（多受影响脚本 XP3 时可按主包对应），资产 `file_path` 保持扁平，严禁按单个 `.ks` / `.tjs` 拆碎。
- **严禁大主包与共享字体入 `.generic`**：绝不将数十至数百 MB 原主包或 `LGBaseFont-*.ttf` 塞入包内。写回脚本接收外部 `fontSourcePath`（默认取只读 `ws.fontsDirectory` 下的 `LGBaseFont-Regular.ttf`），导出时现场经 `calibrateTtfFont()` 生成交付字体副本。

# 原稿与条目

- **结构化定位与计数断言**：每条私有定位保存成员路径 + 字符偏移/行号或 `PSB` 路径数组。提取脚本须断言「提取段数 == 源脚本目标句段总数」（兼容标签内空白如 `[ch text="..." ]`），严禁靠「含日文正则」自举回读。
- **说话人与 `PSB` 文本槽约定**：
  - KAG 剧本将 `【角色】` 或角色宏提取至 `name` 字段提供语境，保留外框与内侧空格坐标；查找键与显示名耦合时保留原键，仅改显示通道。
  - `PSB` 剧本 `scenes[].texts[j]`（记作 `t`）中，`t[0]` 为只读身份/立绘/语音查找键，`t[1]` 为语言槽数组。每条语言槽 `u = t[1][k]` 为 3 元组 `[displayName, rawText, plainLen]` 或带注音 5 元组 `[displayName, rawText, plainLen, readingText, plainText]`：改角色显示名写 `u[0]`（不动 `t[0]`）；改正文写 `u[1]` 并同步更新 `u[2]`（去注音纯文本长度），5 元组同步更新 `u[3]` 与 `u[4]`。
- **语义占位符与注音**：
  - **严禁使用 `[0]` / `[1]` 等无语义数字编号**替代 KAG 标签；行内停顿与变量使用可读占位符并按该游戏实际标签配置 `text-preserve`。
  - 普通读音振假名（`[ruby]` 或 `PSB` 行内 `[注音]字` 5 元组）提取时剥离合并为连续句，严禁保留「译文汉字顶日文假名」；仅双关或异读保留注音结构并译为目标语言。
- **多行结构与安全去重**：保留 `[r]` / `[l]` 的 `\n` 折行与续行全角缩进坐标，**严禁合为单行后写回盲切**；仅对重复 `*label|章节名`、重复 UI 槽与相同系统提示按 `kind + 原文` 合并共享 `loc[]` 去重。
- **拼接上下文与惯用词**：TJS 跨行拼接提示与 `${...}` / `[emb]` 模板记录完整表达式上下文供审校拼回整句核对；KAG3 系统词 `栞` 统一对应「存档」（`はさむ` = 保存、`たどる` = 读取），避免直译为「书签」。

# 翻译后检查

译文写入后，对**全部将写回的条目（显式含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|KAG 语法与控制符|检查行内占位符数量与顺序 100% 一致；检查正文未转义可见 `[` 与非法行首 `;*@`；检查属性引号闭合|可见 `[` 自动转 `[[`，避开非法行首符，恢复漏标或错位控制符；校验失败直接抛错，严禁静默截断|
|TJS 字面量与拼接|检查字符串内无未转义引号/反斜杠且 `\x` 转义与原稿一致；检查作为 TJS 字典键的译文非空串 `""`；回放多段拼接整句|修复转义与非法空键，修齐拼接空格与语序|
|说话人、注音与 `PSB` 同步|核对全工程角色译名一致、无目标语言顶日文假名注音残留、`PSB` `u[2]` 长度与 5 元组 `u[3]` / `u[4]` 同步|统一分歧角色译名；清除残留假名注音并重算长度字段|
|跨代编码无损|Kirikiri2 核对运行链全部 `cp932` 脚本（含未改译文者）无损编为 `utf16le-bom`；Kirikiri Z 核对各载体保持原生编码（`utf8` / `fefe01` / `tjs2100` / `psb`）无损|修正不可编码字符；严禁将 Kirikiri Z 原生 `utf8` 盲转 `utf16le-bom`|
|版式对齐与外置说明|检查手工空格对齐的双栏菜单（如回想页）与定宽按钮，统计最长行供引擎实测；核对外置 `.txt`（`utf8-bom` + CRLF）与 `.html`（`charset=utf-8` 与 `lang`）|收短超长译文或微调空格对齐；补齐外置文档编码与语言声明|

# 写回与验证

## 1. 独立重建与只读门禁

1. **双往返与独立重建**：封包前完成「零改动逐字节往返」与「代表译文样例往返」；正式交付**脱离 `work/`**，仅凭 `.generic` 冻结材料（路线 B 辅以本地原主包）与 `ws.fontsDirectory` 源字体独立生成全部成品。
2. **独立只读门禁**（直接读取落盘产物，不复用写回中间态）：
   - **路线 A / B**：调用 `verifyXp3()`（路线 A 传 `{ requireFlatNames: true }`，路线 B 对照原包传 `expectedChangedNames` 等声明）；商业包逐个调用 `verifyPsb(out, orig, { expectedChanges })` 与 `verifyTjs2100(out, orig, { expectedChangedIndices })`。
   - **路线 C**：核对全部落盘脚本的编码头与正向/逆向替换零污染。
   - **校准字体**：调用 `verifyCalibratedTtf(fontBuf, { requiredChars, ... })` 校验落盘 `LGBaseFont-KR.ttf` 的全表与整文件校验和、独立族名、垂直度量与全译文字符 `cmap` 0 缺字（存在玩家自由输入时严禁子集化）。

## 2. 运行时兼容门禁

**静态回读与自解包全绿绝不代表补丁被引擎加载，也不代表文字渲染正常。** 写回前**必须读取 [runtime-compat.md](references/runtime-compat.md)**，落实对应约束：

- Kirikiri2 / Kirikiri Z 跨代免转区编码矩阵；
- `LGBaseFont` 垂直度量校准、三档免安装私有字体加载、单族名赋值铁律与字体生效三道排雷；
- 补丁挂载拓扑与根目录脚本遮蔽排雷；
- TJS2 运行时补丁与原生引擎探针的语法暗雷及截屏协议。

## 3. 隔离副本实机核验

在独立隔离副本目录中（免转区、保留原日文 EXE 名，按 [runtime-compat.md](references/runtime-compat.md) 的探针与截屏协议隔离存档并启动原游戏），收集以下 **4 项真机证据**：

1. **补丁命中**：断言全部补丁成员 100% 命中目标补丁，拦截子目录静默失效与根级文件遮蔽。
2. **原生解析与零异常**：原生 `KAGParser` 或 `PSBFile` 读回全量剧本无报错，且 `krkr.console.log` 无新增异常。
3. **真实消息层字体与行宽**：游戏初始化后直接断言真实消息层命中目标字体（含重置字体后复核），并实测最宽剧情行不超对话框宽度；若原目录存在旧存档，须在隔离副本中分别核验**空存档**与**旧存档副本**双态。
4. **真实画面截屏验收**：直接对游戏真实窗口或真实消息层截屏，经 `ws.emitImage()` 亲眼检查至少 1 张含目标语言高频字与标点的实景图（如简体中文抽检「这、脑、认、确、时、见、，。」；有输入框、按钮或注音时一并抽检），确认**无阴阳字混排、无剃脚/裁顶、无 `.tft` 劫持、非双层伪粗体**。

两项实机核验红线：

- **禁止假阳性替代**：**严禁新建独立 `Window`/`Layer` 手动赋值 `font.face` 冒充真机字体验收**，也严禁以静态回读或仅查窗口标题冒充实机通过；未覆盖界面如实披露。
- **实机修复必须回包固化**：实机排查修复任何脚本、字体配置或原生插件后，须经 `files.replaces`（`inheritance_mode: "inherit"`）固化回 `.generic`（若编译了 `lgfont.tpm`，同步固化 `lgfont.c` 与 `lgfont.def`），再脱离 `work/` 独立重建交付物；严禁在交付目录夹带探针、`patch2.xp3` 或测试存档。

# 交付说明

每次交付都明确说明安装方式与随附字体关系：

- 交付产物**按原游戏相对路径平铺**在译文根目录（除非用户明确要求，不套额外 `.zip`）；安装前先备份原游戏目录，将全部交付文件复制到对应位置覆盖或合并后，直接双击原主程序免转区运行。
- 说明随附的校准字体副本（如 `LGBaseFont-KR.ttf`）及按需附带的原生插件（`plugin64/lgfont.tpm` 或 `plugin/lgfont.tpm`）必须与补丁按相对路径同级放置，**无需安装到 Windows 系统字体**；若误删字体文件，游戏将自动回退至系统字体。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|存在无法解密的加密 `.xp3`|其中的文字仍显示原文，需要对应游戏的解密插件或方法才能处理|
|存在 `.sig` 签名文件且采用 `patch.xp3` 路线|请勿覆盖原 `data.xp3`、主程序或删除 `.sig`；卸载补丁只需移除 `patch.xp3`、随附字体及按需附带的 `lgfont.tpm`|
|原游戏目录存在旧存档（如 `savedata/*sc.ksd` 或乱码命名的旧档）|未改写用户旧存档；旧档记录的原日文字体已在运行期自动切换为新字体，但原版在非日区系统生成的乱码旧档配置不会自动继承，建议开新档体验|
|原生 Win32 顶部菜单或系统弹窗含译文|在对应目标语言系统区域下直接运行即可；其他系统区域下原生系统菜单与弹窗可能受系统代码页影响|
|存在未处理的贴图文字（标题/菜单/按钮图）、音视频或外置说明书|说明保持原文的图像/音视频范围及译后说明书的放置位置|
|受环境限制未完成全流程通关或部分界面实机截图核验|如实区分「已实机截屏/探针确认」与「仅静态校验」的范围|
