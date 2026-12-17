---
name: escude
description: 翻译、审校、分析、修改 Escude 游戏前必须加载
---

内置解析器不识别 Escude / ACPX 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 `ESC-ARC2` + `acp\0` 体系下的两代脚本（`ESCR1_00` / `@mess:__`）与两代数据库（`LIST` / `mdb\0`），默认走「**`LGBaseFont` 原生位图字库重建 + CP932 安全格位映射 + 双轨分离原生 Win32 文本（零 DLL）**」路线，面向简体中文 Windows（`ACP = 936`）免转区免装字直启。

跨代码页通用原则与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；Escude 专属 `ESC-ARC2` 排序重排协议、位图字库色彩保真铁律、双轨原生 Win32 处理与明文源码探针协议按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 载体定型、防误判与真相源确认

根目录 `data.bin` 常被内置扫描误判为 WOLF RPG，先对全部 `.bin` 用 `isEscArc2()` 核验 8 字节魔数 `ESC-ARC2`，再分类盘点：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|主逻辑源码包|与游戏同名的 `<Product>.bin`（解包含明文 `.c`/`.h`/`.inc`，常经 `acp\0` 压缩）|**权威真相源**：先精读 `misc/text.c`（字库路径、格位公式、半角宽、外部 `Face` 开关）、`global.c`（`convert_htoz` 半角表）、主控 `.h/.c`（`LIST` 步长与活跃表）及 `main.c`/`global.h`（窗口标题来源），剪枝死表与死源码|
|无源码包或强加壳 EXE|无明文 `.c` 源码包，或主 `.exe` 含高熵加密节（熵 `7.9+`）|直接探测 `script.bin`、`data.bin`、`gfx.bin` 二进制头与字库网格；不强行脱壳或硬修加壳主 `.exe`|
|剧情脚本包|`script.bin`（`acp\0` 解压后核验魔数）|区分 `ESCR1_00` 单文件脚本与 `@code:__`（`.bin` 字节码，不译）+ `@mess:__`（`.001` 消息表，待译）|
|结构化数据库|`data.bin`（早期作可在主逻辑包内），另查 `credit.txt` 与部位 `.csv`|区分定长 `LIST` 分块表与变长 `mdb\0` 多表池，结合源码或内容确定活跃表与可译列|
|图形封包与原生字库|`gfx.bin` 下的 `font\` 目录（`.bmp`/`.png` 格位页）|盘点档位、页号、尺寸、色彩模式（`P` 灰阶调色板 / `L` / `RGB`）与单字节页布局；CG/立绘/UI 贴图与音视频默认原样保留|
|原生配置与可执行文件|`configure.cfg`、`configure.exe`、主 `.exe`|核实窗口标题真实来源；核查退出确认 `MessageBoxA` 与 `DLGTEMPLATEEX` 对话框|
|外置说明文档|根目录 `readme.txt` 等纯文本（常为 `CP932`）|核验编码后按内置文本独立导入|

## 可译文本、排除项与保护池边界

- **必排除（程序标识与死数据）**：`@code:__` 字节码；图像/音频资源注册表（`enum_gfx`/`db_gfx`/`db_graphics`/`db_sounds`）；排版禁则配置（`LT_TXT_*`）；源码注释、`mbox()` 诊断、`global.c` 转换表及未加载旧作残留。
- **保留原文并纳入 `reservedChars`**：声优与制作人员署名、有意保留原文的界面标签与固定符号不送译，且须把其字符传入 `reservedChars`，防止重映射覆写原字格。

# 导入准备

## 底层原语与自包含打包

所有确定性 `ESC-ARC2` 归档、`acp\0` 压缩、两代脚本/数据库、格位映射与通用 `CP932`/`GBK` 编解码一律复用零外部依赖模块，封包时通过 `ws.skillPath` 拷入 `work/pkg/`，仅使用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/encoding.mjs"), "work/pkg/encoding.mjs");
await copyFile(ws.skillPath("escude", "scripts/escude.mjs"), "work/pkg/escude.mjs");
```

模块导出分工：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./encoding.mjs`|`isSjisLeadByte`、`decodeCp932`、`encodeCp932`、`encodeGbk`|严格编解码，遇不可表示字符即抛错|
|`./escude.mjs`<br>归档与压缩|`isEscArc2`、`readEscArc2`、`findEscArc2Entry`、`readEscArc2Entry`、`writeEscArc2`、`verifyEscArc2`、`compareAsciiIgnoreCase`、`isAcp`、`decompressAcp`、`compressAcp`|大包传同步读取器 `{ size, read(offset, length) }`；`writeEscArc2` 默认保序，单传 `indexOrder` 仅重排索引不动载荷；`verifyEscArc2` 核对二分命中、种子、名表与未改成员|
|`./escude.mjs`<br>脚本、数据库与格位|`isEscr1`/`readEscr1`/`writeEscr1`/`verifyEscr1`、`isMess001`/`readMess001`/`writeMess001`/`verifyMess001`、`isListDb`/`readListDb`/`patchListField`/`writeListDb`/`verifyListDb`、`isMdb`/`readMdb`/`readMdbStringBytes`/`writeMdb`/`verifyMdb`、`sjisToJisCell`、`jisCellToSjis`、`buildEscudeCharmap`|`ESCR1_00` 保持字节码区零改动与 `#0` 空哨兵；`@mess:__` 自动 `XOR 0x55`；`LIST` 兼容 `9999`/`-1`/附载尾块并强验 `len < fieldSize`；`mdb\0` 尾部去重追加新串；`buildEscudeCharmap` 避开尾字节 `0x5C`/`0x7F`、`>= 0xED` 与 `reservedChars`|

## 字库路线与双轨分包约束

1. **首选（默认）：原生位图字库重建**——使用只读 `ws.fontsDirectory` 下的 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf` 经 `@lg/uv`（`Pillow` + `fonttools`）重绘 `gfx.bin` 格位页，源码可控时锁死 `FT_SYSTEM` 屏蔽外部 `Font.Face`（若字库为单套小体积且源码可改 `DIR_FONT`，可重定向至小主包免重打百兆 `gfx.bin`）。
2. **止损边界**：仅当作品确实无位图字库，或主 EXE 强加壳且无法核实位图绘字链时，列明局限并止损（若用户明确要求才另议外置重映射字体与区域环境要求）。

分包硬约束：

- **游戏内文本强耦合单包**：共用同一 CP932 格位映射的脚本包、数据包、源码包与字库重绘脚本合入**单个扁平 `.generic` 包**。
- **严禁共享 TTF 或百兆大包入 `.generic`**：`LGBaseFont-*.ttf` 从 `ws.fontsDirectory` 读取；百兆 `gfx.bin` 或仅重排索引的 `snd.bin`/`map.bin` 记入工程知识「本地路径」。
- **原生 Win32 文本独立分轨**：`configure.cfg`、未加壳 `configure.exe` 或主 `.exe` 退出确认弹窗单独封包，**严禁把 GBK/UTF-16LE 混入 CP932 格位映射池**。

# 原稿与条目

- **结构化定位**：`ESCR1_00`/`@mess:__` 记 `(file, strIdx)`；`LIST` 记 `(file, blockId, rowIdx, colOffset, fieldSize)`；`mdb\0` 记 `(file, table, rowIdx, col)`；C 源码字面量记 `(file, byteOffset, byteLen)`。
- **`ESCR1_00` 半角假名压缩还原**：旧/中代常将假名与标点压为单字节（`0xA0`→`　`、`･`→`…`、`｡｢｣､`→`。「」、`、`0x1B` 转义），提取对照 `global.c:convert_htoz()` 还原，写回核查是否会被运行时二次改写。
- **说话人、控制符与 C 字面量红线**：显示姓名取自数据库姓名表时以数据库表为唯一写回源；保护 `<r>`、`<font ...>`、`%s`/`%d`、`%{...}`，剥离普通读音 `<ruby text='...'>` 合句；写回 `.c`/`.h`/`.inc` 严禁含裸 `"` 与 `\`（含双字节尾字节 `0x5C`）。

# 翻译后检查

译文写入后，对**全部待写回条目（含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|控制符、占位符与注音|校验 `<r>`、`<font ...>`、`%s`/`%d`、`%{...}` 一致；扫描残留纯读音 `<ruby>`|恢复漏标控制符，清除残留日文假名注音|
|定长字段与缓冲上限|对全部 `LIST` 条目试编并断言 `encoded.length < fieldSize`；核对姓名栏与单句上限|收短超长译文，严禁静默截断|
|C 字面量与 `0x5C`|检查写回 `.c`/`.h`/`.inc` 无裸 `"` 与 `\`；原生源码标题按 `GBK` 写成 `\xHH` 转义|`buildEscudeCharmap()` 默认避开双字节尾字节 `0x5C`，单字节引号/反斜杠单独处理|
|说话人与全字符覆盖|交叉比对脚本与数据库姓名表；合并译文、透传项与署名试编 `charmap.encode()` 并核对 `LGBaseFont` `cmap` 0 缺字|统一分歧译名；兼容汉字做 `NFKC` 回退，不可映射立即报错|
|替换包继承防漂移|经 `files.replaces` 重建后按私有定位全量 diff|修复同原文自动继承引发的短标签/重名漂移|

# 写回与验证

## 1. 独立重建与只读门禁

封包前完成零改动逐字节往返与真实中文样例往返；正式交付脱离 `work/` 仅凭 `.generic` 材料、`ws.fontsDirectory`（及必要本地大包）独立生成成品，再对落盘产物执行只读校验：

- `verifyEscArc2(out, orig, { comparator, expectedChangedNames })` 断言全量二分命中、无重名冲突且未改成员逐字节一致；
- `verifyEscr1`/`verifyMess001` 传 `{ expectedChangedIndices }`、`verifyListDb` 传 `{ expectedChangedBlockIds }`、`verifyMdb` 传 `{ expectedChanges }`（每项 `{ table, row, col }`），另按原稿坐标回读确认与预期字节一致；
- 位图字库逐页断言原色彩模式（`P`/`L`/`RGB`）一致、未改格零变动、重绘格墨迹不越格且半角右半区清零；
- 修改未加壳 EXE 时断言 `.text` 与声明槽位外零改动、`DLGTEMPLATEEX` 重解析通过。

## 2. 运行时兼容门禁与隔离副本实机核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，落实 `ESC-ARC2` 比较器跨代实证、位图色彩保真与双轨原生 Win32 策略。

在独立隔离副本目录（明文源码版临时把 `save_path` 重定向至 `"."`）于简体中文 Windows（`ACP = 936`）免转区直启，收集 **4 项实机证据**：① 全封包索引 100% 命中（明文源码版用 `pack_open()` 探针断言 `miss === 0`）；② 主窗标题与关闭退出 `MessageBoxA` 无乱码；③ `gsave()`（只截彩色文字层，禁截独立 `ALPHA` 层）或窗口截图验收开场对白、姓名与设置页样例；④ 实机修复经 `files.replaces` 回包固化后再脱离 `work/` 重建，严禁残留探针与测试档。

# 交付说明

每次交付都明确说明安装方式、验证环境与强配套关系：

- 交付产物按原相对路径平铺；备份原目录后覆盖运行。
- 明确强调 **共享同一 CP932 映射的脚本包、数据包、源码包与字库封包必须成套覆盖**，已验证环境为简体中文 Windows（`ACP = 936`）免转区、免装字体直启。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|按 `LCID 2052` 重排了 `ESC-ARC2` 索引|补丁绑定简体中文 Windows 免转区运行；勿挂日语转区（LE/LR）|
|主窗口标题、退出弹窗或强加壳 EXE 未处理|说明具体哪些原生窗口/弹窗保留日文，不影响游戏内正文显示|
|存在玩家自由输入（自定义角色名或备注）|手输入超出当前字库映射的生僻字无法显示，建议使用常见共用字|
|存在未处理的贴图文字、音视频或外置说明|说明保持原文的范围及译后说明位置|
|受环境限制未完成全流程或部分界面实机核验|如实区分已实机探针/截图确认与仅静态校验的范围|
