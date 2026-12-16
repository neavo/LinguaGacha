---
name: escude
description: 翻译、审校、分析、修改 Escude 游戏前必须加载
---

内置解析器不识别 Escude / ACPX 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 `ESC-ARC2` + `acp\0` 体系下的两代脚本（`ESCR1_00` / `@mess:__`）与两代数据库（`LIST` / `mdb\0`），默认走「原生位图字库重建（`ws.fontsDirectory` `LGBaseFont`）+ CP932 安全格位映射 + 双轨分离原生 Win32 文本」的免安装字体路线。

跨代 `ESC-ARC2` 排序判定与仅重排索引协议、原生位图字库色彩模式与重绘铁律、双轨原生 Win32 处理与加壳 EXE 止损、明文源码隔离副本探针协议，按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型、防误判与真相源确认

游戏根目录的 `data.bin` 常被内置来源识别器误判为 WOLF RPG。**严禁凭文件名或目录外观判定引擎与格式**，先对全部 `.bin` 用 `isEscArc2()` 核验 8 字节魔数 `ESC-ARC2`，再按以下形态盘点全部候选材料：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|主逻辑源码包|与游戏同名的 `<Product>.bin`（解包后含大量明文 `.c`/`.h`/`.inc`，常经 `acp\0` 压缩）|**权威真相源**：优先精读 `misc/text.c`（字库路径、格位公式、半角宽、外部 `Face` 开关）、`global.c`（`convert_htoz` 半角表、变量语法）、主控 `.h/.c`（`LIST` 结构体步长与实际加载表清单）及 `main.c`/`global.h`（窗口标题来源），据此剪枝未加载的旧作残留表与死源码|
|无源码包或强加壳 EXE|无明文 `.c` 源码包，或主 `.exe` 含多个无名高熵节（熵接近 7.9–8.0）|直接探测 `script.bin`、`data.bin`、`gfx.bin` 二进制头与字库网格；不强行脱壳或二进制硬修加壳主 `.exe`|
|剧情脚本包|`script.bin`（`acp\0` 解压后核验魔数）|区分 `ESCR1_00` 单文件脚本与 `@code:__`（`.bin` 字节码，不译）+ `@mess:__`（`.001` 消息表，待译）两代形态|
|结构化数据库|`data.bin`（早期作也可位于主逻辑包内），另留意同包 `credit.txt` 与分包部位 `.csv`|按魔数区分定长 `LIST` 分块表与变长 `mdb\0` 多表池；结合源码或内容确定活跃表与可译列|
|图形封包与原生字库|`gfx.bin` 下的 `font\` 目录（`.bmp` 或 `.png` 格位页）|盘点档位数、页号规则、像素尺寸、色彩模式（`P` 灰阶调色板 / `L` / `RGB`）与单字节页布局；仅字库页属文字渲染资源，CG/立绘/UI 贴图与音视频默认保持原样|
|原生配置与可执行文件|`configure.cfg`、`configure.exe`、主 `.exe`|核实窗口标题实际来自 `configure.cfg` 还是源码 `caption()`；核查关闭窗口退出确认等高可见度 `MessageBoxA` 与 `DLGTEMPLATEEX` 对话框|
|外置说明文档|根目录 `readme.txt` 等纯文本（常为 CP932）|核验真实编码后按内置文本独立导入，不并入游戏本体 `.generic` 包|

## 可译文本、排除项与字库保护池边界

以下内容须在导入前精确分流，严禁盲扫「含日文即提取」：

- **必排除（程序标识与死数据）**：`@code:__` 字节码与常量池；图像/音频资源注册表（如 `enum_gfx`/`db_gfx`/`db_graphics`/`db_sounds`）；排版禁则与标点配置项（如 `LT_TXT_*`）；源码注释、`mbox()` 系统诊断与 `global.c` 转换表；启动代码未加载的旧作残留文件与废弃源码。
- **保留原文并纳入字库保护池**：声优与制作人员署名（常混在角色表后段，须按源码或数据内容核实分界下标）、有意保留原文的界面标签或固定符号，均不送译，且必须把它们使用的字符传入 `reservedChars`，防止重映射槽位覆写原字格。

# 导入准备

## 底层原语与自包含打包

全部确定性 `ESC-ARC2` 归档、`acp\0` 压缩、`ESCR1_00` / `@mess:__` 脚本、`LIST` / `mdb\0` 数据库与 CP932↔JIS 安全格位映射，一律复用零外部依赖模块 [scripts/escude.mjs](scripts/escude.mjs)，禁止手写第二套密钥流、LZW 解码或槽位枚举逻辑。

从 `read_skill` 返回的 `base_url` 拷入 `work/pkg/`，封装 `.generic` 时随写回脚本同目录存放，仅使用相对导入 `./escude.mjs`：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(new URL("scripts/escude.mjs", base_url), "work/pkg/escude.mjs");
```

`escude.mjs` 导出接口分工与硬约束如下：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`ESC-ARC2` 归档|`isEscArc2`、`readEscArc2`、`findEscArc2Entry`、`readEscArc2Entry`、`writeEscArc2`、`verifyEscArc2`、`compareAsciiIgnoreCase`|大包传同步读取器 `{ size, read(offset, length) }`。`writeEscArc2` 返回完整 `Buffer`，默认保序，单传 `indexOrder` 只重排索引。`verifyEscArc2` 核对二分命中、原包种子、名表和未声明变更的成员。|
|`acp\0` 压缩|`isAcp`、`decompressAcp`、`compressAcp`|`decompressAcp` 强校验大端解压长度；`compressAcp` 用 9-bit 字面量 + 周期 `258` 清表生成 100% 兼容引擎的无损流|
|两代剧情脚本|`isEscr1`/`readEscr1`/`writeEscr1`/`verifyEscr1`、`isMess001`/`readMess001`/`writeMess001`/`verifyMess001`|`ESCR1_00` 保持字节码区逐字节不动与 `#0` 空哨兵，返回原始字节供调用方按本作半角表还原；`@mess:__` 自动执行 `XOR 0x55` 读写与未改索引校验|
|两代数据库|`isListDb`/`readListDb`/`patchListField`/`writeListDb`/`verifyListDb`、`isMdb`/`readMdb`/`readMdbStringBytes`/`writeMdb`/`verifyMdb`|`LIST` 兼容全部尾块形态（`9999`/`-1`/附载尾块），`patchListField` 强验 `len < fieldSize` 并写 `NUL` + 空格填充；`mdb\0` 仅向 `string_pool` 尾部去重追加新串并更新 `type === 4` 偏移，零破坏原引用|
|编码与格位映射|`decodeCp932`、`encodeCp932`、`encodeGbk`、`sjisToJisCell`、`jisCellToSjis`、`buildEscudeCharmap`|严格编码遇不可表示字符即抛错；`buildEscudeCharmap` 避开双字节尾字节 `0x5C`/`0x7F`、`>= 0xED` 越界区及 `reservedChars`，输出双向编解码器、全量在用格位 `entries` 与重映射格位 `remapped`|

## 字库路线决策与双轨分包约束

导入前按以下唯一优先级确定字库方案，并记入工程知识与包内定位说明：

|优先级|路线|适用条件|硬约束|
|---|---|---|---|
|**1（首选）**|**原生位图字库重建**|`gfx.bin` 存在可核验的格位字库页（`.png`/`.bmp`），且引擎默认 `FT_SYSTEM` 走格位绘字|使用运行时只读 `ws.fontsDirectory` 下的 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf` 经 `@lg/uv` 调用 `Pillow` + `fonttools` 重绘全量在用/目标字库页；源码可控时锁死 `FT_SYSTEM` 屏蔽外部 `Font.Face` 覆盖|
|**1b（同级优化）**|**字库路径重定向到小主包**|满足路线 1，且源码可改 `DIR_FONT`、字库为单套小体积（如少量 BMP）|将 `DIR_FONT` 指向 `<Product>.bin` 对应路径并把重绘字库写入主包，免重打百兆 `gfx.bin`|
|**2（兜底）**|**CP932 重映射 TTF**|无可用位图字库，或主 EXE 强加壳且无法核实位图绘字链|从 `ws.fontsDirectory` `LGBaseFont` 生成独立族名重映射双字重 TTF（保留完整 CP932 原字集），交付时须明确要求用户安装字体及对应区域环境|

三项分包与底稿硬约束：

- **游戏内文本强耦合单包**：共用同一套 CP932 格位映射的脚本包、数据包、源码包与字库生成脚本归入**单个扁平主 `.generic` 包**，确保脚本、数据库与字库永不失步。
- **严禁将共享 TTF 或无谓大包塞入 `.generic`**：`LGBaseFont-*.ttf` 一律通过写回参数从 `ws.fontsDirectory` 读取，绝不打进 `.generic`；百兆级 `gfx.bin` 或仅需重排索引的 `snd.bin`/`map.bin` 按需记入工程知识「本地路径」，包内仅冻结必要底稿与依赖版本声明（如 `Pillow`、`fonttools`）。
- **原生 Win32 文本独立分轨**：若需处理 `configure.cfg`、未加壳 `configure.exe` 或主 `.exe` 退出确认弹窗（`.rdata` GBK / `.rsrc` `DLGTEMPLATEEX` UTF-16LE），按**独立 `.generic` 包**封装（仅依赖标准库），**严禁把 GBK/UTF-16LE 原生串混入游戏内 CP932 格位映射池**。

# 原稿与条目

- **结构化私有定位**：每条记录明确保存成员路径与结构坐标——`ESCR1_00`/`@mess:__` 保存 `(file, strIdx)`；`LIST` 保存 `(file, blockId, rowIdx, colOffset, fieldSize)`；`mdb\0` 保存 `(file, table, rowIdx, col)`；C 源码字面量保存 `(file, byteOffset, byteLen)`。严禁靠「含日文正则」自举回读定位。
- **`ESCR1_00` 半角假名压缩还原**：旧/中代 `ESCR1_00` 常把平假名、标点与全角空格压为单字节（常见 `0xA0`→`　`、`･`→`…`、`｡｢｣､`→`。「」、`、半角片假名→全角平假名、`0x1B` 转义）。提取前须对照本作 `global.c:convert_htoz()` 还原为标准日文；写回前核查是否会被运行时 `convert_htoz()` 二次改写（如将脚本内 ASCII `!`/`?` 转为全角 `！`/`？`）。
- **说话人显示源与上下文分离**：核实游戏实际显示姓名取自数据库姓名表（`db_scr`/`enum_scr`/`db_scripts`）还是脚本内联；取自数据库表时，脚本条目的 `name` 仅作翻译语境，写回以数据库姓名表为准并保持全工程一致。
- **控制标记与 C 字面量红线**：保护 `<r>` 换行、`<font ...>`、`%s`/`%d`、`%{...}` 及居中/续行包装；普通读音 `<ruby text='...'>` 提取时剥离合并为连续句，仅双关或异读保留结构并译为目标语言，杜绝译文汉字顶日文假名残留；写回 `.c`/`.h`/`.inc` 的字符串严禁含裸 `0x22`（`"`）与 `0x5C`（`\`，含双字节尾字节 `0x5C`）。

# 翻译后检查

译文写入后，对**全部待写回条目（显式含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|控制符、占位符与注音|校验 `<r>` 数量与位置、`<font ...>`、`%s`/`%d` 顺序及 `%{...}` 一致；扫描残缺 `<ruby>` 与译文顶日文假名|恢复漏标或错位控制符，清除残留纯读音假名|
|定长字段与缓冲上限|对全部 `LIST` 条目试编并断言 `encoded.length < fieldSize`；核对姓名栏与脚本单句字节上限（如 `< 256` / `< 1024`）|超长译文收短，严禁静默截断|
|C 字面量与 `0x5C`|检查写回 `.c`、`.h`、`.inc` 的字节，禁止裸 `"` 与 `\`|`buildEscudeCharmap(requiredChars, { reservedChars })` 默认避开双字节尾部的 `0x5C`。另行处理单字节引号和反斜杠。原生标题按 CP936 写成 `\xHH` 转义。|
|说话人强一致|交叉比对脚本 `name` 译名与数据库实际显示姓名表|统一分歧译名，以数据库姓名表为最终显示源|
|全字符覆盖与保护池|合并全部译文、`RULE_SKIPPED`、保留署名与动态数字/符号试编 `charmap.encode()`，校验 `LGBaseFont` `cmap` 0 缺字|兼容汉字做 `NFKC` 规范回退或替换；遇不可映射字符立即报错|
|替换包继承防漂移|经 `files.replaces` 重建 `.generic` 后，按私有定位对替换前后全部条目的译文做全量 diff|因同原文自动继承导致的短标签或重复台词译文漂移，按原快照立即补回|

# 写回与验证

## 1. 独立重建与只读门禁

1. **双往返与独立重建**：封包前完成「零改动逐字节往返」与「真实中文样例往返」；正式交付**脱离 `work/`**，仅凭 `.generic` 冻结材料、外部 `ws.fontsDirectory`（及必要的本地大包）独立重建全部交付物。
2. **独立只读门禁**（直接读取落盘成品，不复用写回中间态）：
   - 对全部改写或重排索引的 `.bin` 调用 `verifyEscArc2(out, orig, { comparator, expectedChangedNames })`（大包传同步随机读取器），断言全量二分命中、无重名冲突且未声明成员逐字节一致；
   - 将成品、原稿和允许变更的坐标分别传给校验函数。`verifyEscr1` / `verifyMess001` 用 `{ expectedChangedIndices }`，`verifyListDb` 用 `{ expectedChangedBlockIds }`，`verifyMdb` 用 `{ expectedChanges }`，每项为 `{ table, row, col }`。另按原稿坐标回读译文，确认与预期字节一致。
   - 原生位图字库逐页校验色彩模式（`P` 调色板 / `L` / `RGB`）与原图一致、未改格逐像素零变动、重绘格墨迹不越格且半角右半区清零；
   - 修改了未加壳 EXE 时，逐字节断言 `.text` 与声明槽位外零改动，`DLGTEMPLATEEX` 重解析核验全部控件元数据与 4 字节对齐。

## 2. 运行时兼容门禁

**静态回读与自解包全绿绝不代表免转区可加载，也不代表文字渲染正常。** 写回前**必须读取 [runtime-compat.md](references/runtime-compat.md)**，落实：

- `ESC-ARC2` 比较器跨代实证（确认 ASCII ordinal 保序，还是用原 CP932 字节按目标 LCID 仅重排索引）；
- 原生位图字库原色彩模式保真、高分母图缓存、`FT_SYSTEM` 锁死及半角宽/设置样例裁切排雷；
- 双轨原生 Win32 窗口标题与退出确认弹窗（ACP 936 防乱码）及强加壳 EXE 止损边界；
- 明文源码隔离副本探针与无打扰截屏协议。

## 3. 隔离副本实机核验

在独立隔离副本目录中（清 `Zone.Identifier`、不污原游戏与真实存档，明文源码版将 `save_path` 重定向到 `"."`），于目标中文 Windows（ACP 936）免转区直接启动，收集以下 **4 项实机证据**：

1. **全封包索引命中**：明文源码版用 `pack_open()` 探针实测受影响 `.bin` 100% 命中（`miss === 0`）；无源码版实测进游戏加载剧情、图像与音频无缺失弹窗。
2. **窗口标题与退出弹窗**：核对主窗口标题栏中文无乱码；触发关闭窗口核对退出确认 `MessageBoxA` 无乱码且取消/确定响应正常。
3. **正文、说话人与设置页实机验图**：用引擎 `gsave()`（**只截彩色文字层，严禁对独立 `ALPHA` 图层调 `gsave`**）或窗口截图经 `ws.emitImage()` 亲眼验收开场对白、角色姓名、设置页字体样例——确认无缺字、无阴阳字混排、无裁顶/剃脚、半角居中无偏移。
4. **回包固化与清场**：实机排查发现的任何补丁修复，须经 `files.replaces`（`inheritance_mode: "inherit"`，并做继承 diff）固化回 `.generic` 后再脱离 `work/` 独立重建；交付目录绝不残留探针代码、`.probe` 或测试存档。

两条红线：**严禁以静态回读或离线拼图冒充实机通过**；遇强加壳 EXE 导致部分原生弹窗或探针不可行时，如实披露已验与未验范围，不硬破 EXE。

# 交付说明

每次交付都明确说明安装方式、验证环境与强配套关系：

- 交付产物**按原游戏相对路径平铺**在译文根目录（除非用户要求，不套额外 `.zip`）；安装前先备份原游戏目录，将交付文件覆盖到原目录后运行。
- 明确强调**共享同一 CP932 映射的脚本包、数据包、源码包与字库封包（或重映射 TTF）必须成套一起覆盖**，不可单独替换其中某一个文件。
- 明确写出已验证的系统区域/代码页（如简体中文 Windows ACP 936 免转区）以及是否免安装字体。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|按目标区域（如 LCID 2052）重排了 `ESC-ARC2` 索引|补丁绑定简体中文 Windows 免转区运行；勿挂日语转区工具（LE/LR），日语系统区域下需另行重建索引|
|采用兜底 CP932 重映射 TTF 路线|需先安装随附的字体文件，并在 `configure.exe` 中选中对应字体名；说明所需的系统区域要求|
|主窗口标题、退出弹窗或加壳 EXE 未处理|说明具体哪些原生窗口/弹窗仍保留日文或在非日区下可能乱码，不影响游戏内正文显示|
|存在玩家自由输入（如自定义角色名或存档备注）|手输入的非映射简体字超出当前 CP932 字库覆盖范围时可能无法显示，建议保留默认名或使用常见共用字|
|存在未处理的贴图文字（CG/立绘/按钮图）、音视频或外置说明|说明保持原文的图像/音视频范围及译后说明书/配置对照文档的位置|
|受环境限制未完成全流程通关或部分界面实机核验|如实区分「已实机探针/截图确认」与「仅静态/离线校验」的范围|
