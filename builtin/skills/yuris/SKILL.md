---
name: yuris
description: 翻译、审校、分析、修改 YU-RIS 游戏前必须加载
---

内置解析器不识别 YU-RIS 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 YU-RIS `v466`～`v488`，默认走「**SJIS 安全隧道 + 32 位 `version.dll` 代理（仅 17 导出、0 字节改主程序）+ 私有校准 `LGBaseFont-YR.ttf`**」路线。

跨代码页通用原则、32 位代理构建通则与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；YU-RIS 专属四层故障面、`version.dll` 挂钩细则与后台核验要点按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 目录定位与归档识别

确认实际游戏目录与真实封包，建立待提取清单：

- **定位游戏主目录**：部分发行包外层仅放安装器，真正游戏在 `data/` 子目录；排除解压 EXE 遗留的 `.rsrc/version.txt` 等 PE 节目录。
- **按魔数识别归档**：统一用 `isYpf()` 按 `YPF\0` 魔数判定真实封包，不可仅凭扩展名（部分作品把 MPEG-2 视频命名为 `.ypf`）。
- **容忍相邻子版本混编**：同一归档常混存相邻版本脚本（如 `v479` 包内含 `v480`、`v488` 内含 `v486`），不要断言全部 `YSTB` 版本号等于归档头版本；遇 `v466` 以下、`v5xx` 或自定义加密变体先核实头部与密钥规则。

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|独立脚本包|根目录 `ysbin.ypf` 或 `pac/ysbin.ypf`、`pac/bin.ypf`（1～5 MB），旁有媒体包|本体文本主入口|
|合并单大包|根目录 `data.ypf` 或 `data/pac/data.ypf`（数十至数百 MB，内含 `ysbin\*.ybn` 与媒体）|仅读取其中的脚本与元数据成员|
|随附说明文档|根目录或子目录 `.txt`（常见 `CP932`）|核验解码无乱码后按内置文本独立导入|
|配置、媒体与引擎元数据|`エンジン設定.exe`、`yscfg.dat`、`cg.ypf`/`bgm.ypf`/`voice.ypf`、`save\*.sd` 及 `yse.ybn`/`ysv.ybn`/`yst.ybn`|默认原样保留|

## 脚本可达性与死脚本过滤

YU-RIS 归档常残留大量未引用模板甚至另一部作品的整批死脚本（单作可占九成以上），提取前交叉核对三份元数据：

1. **以 `yst_list.ybn`（`YSTL`）为基线**：排除未登记脚本及源路径明确为测试/样例的脚本（如 `テストサンプル`、`目パチテスト用`）。
2. **用 `ysl.ybn`（`YSLB`）交叉复核**：检查各 `scriptId` 是否有可达标签或被入口脚本调用。
3. **核查版本分裂与角色表**：成批出现版本号异于主线且未登记在 `YSTL` 或角色表的脚本，记录依据后剔除。

## 文本来源与消费语义

所有指令编号（如 `WORD` 在不同版本可为 `91` 或 `106`）必须由 `parseYscm()` 从同包 `ysc.ybn`（`YSCM`）动态解析，**严禁硬编码 opcode**。

|来源|典型指令 / 位置|提取原则|
|---|---|---|
|主线对白与旁白|`WORD` 指令（`type === 0` 数据切片）|按指令顺序提取；结合紧邻的 `_` 内嵌表达式聚合整句，避免拆碎语序|
|角色显示名|`GOSUB` 调用 `es.CHAR.NAME` 等登记脚本|区分「查找键」与「显示名」：只译显示名，保留查找键原值|
|剧情选项|`GOSUB` 调用 `ES.SEL.SET` 等选项脚本|仅提取可见选项文案，核对是否兼作分支比较值|
|界面、菜单与弹窗|`MENU`、`DIALOG`、`es.DIALOG.*`、`es.INPUT.STR.SET` 及拼装回想/历史/存档槽/日期的 `LET`/`GOSUB` 参数|经 `scanTlvLiterals()` 扫描完整表达式提取可见字面量；核对消费代码区分玩家可见历史（如 `es.LOG.WRITE`）与内部调试日志（如 `es._mes`/`es.MakeLog`），排除路径、变量名、标签名与比较键|
|窗口标题|`yscfg.ybn`（`YSCF`）尾部标题串|经 `parseYscf()` 提取，写回时仅替换标题长度与内容|
|字体、注音与外字配置|`FONT`/`FONT.NAME`、`es.GAIJI.MARK.SET`、主定义 `RUBY` 声明|用于确认注音定界符与外字映射；走 `version.dll` 代理主路线时不改写脚本字体名|

# 导入准备

## 底层原语与自包含打包

全部确定性二进制读写、隧道编码、字体校准与 32 位代理脚手架一律复用零外部依赖模块，禁止手写第二套 YPF 目录、恢复区、YSTB 加解密、控制流重定位或 PE 导出转发逻辑。封包时通过 `ws.skillPath` 拷入 `work/pkg/`，仅使用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/encoding.mjs"), "work/pkg/encoding.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
await copyFile(ws.skillPath("yuris", "scripts/yuris.mjs"), "work/pkg/yuris.mjs");
```

模块导出分工：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./encoding.mjs`|`isSjisLeadByte`、`decodeCp932`、`encodeCp932`、`createSjisTunnel`|原生 `CP932` 直出，表外 BMP 字符分配静态隧道槽、预留 `0xF8..0xF9` 供 DLL 动态输入与非 ASCII 路径回写；`exportTunnelCHeader()` 生成标准 C 表头|
|`./font.mjs`|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|从只读 `ws.fontsDirectory/LGBaseFont-Regular.ttf` 现场生成独立族名 `LGBaseFontYR` 校准副本并校验全表与 `cmap` 0 缺字|
|`./proxy-dll.mjs`|`buildProxyScaffold`、`ZIG_CC_X86_BASE_ARGS`|解析 `SysWOW64\version.dll` 全量 17 导出，一键产出 `.def`、转发跳板 `.c` 与 `lg_proxy_core.h`|
|`./yuris.mjs`<br>归档与元数据|`isYpf`、`readYpf`、`readEntryData`、`exportArchiveMeta`、`buildUpdateYpf`、`writeYpf`、`verifyYpf`、`parseYscm`、`parseYstl`、`parseYslb`、`parseYscf`、`patchYscfCaption`|按压缩标志安全读取（严禁对未压缩成员 `inflate`）；默认经 `buildUpdateYpf()` 按 `nameHash` 升序生成 `update1.ypf` 增量包，需要整包重封时 `writeYpf()` 自动保留未改物理边界与去重|
|`./yuris.mjs`<br>字节码读写|`deriveYstbKey`、`parseYstb`、`scanTlvLiterals`、`replaceTlvLiterals`、`buildYstb`、`verifyYstb`|`type !== 0` 表达式仅用 TLV 局部替换；写回一律经 `buildYstb()` 全量重排并重定位全部控制流跳转（含节尾 `dataLen` 偏移），严禁原地覆盖或池尾追加|

## 分包与底稿冻结粒度

- **合并单包与扁平路径**：全部可译 `yst*.ybn`、`yscfg.ybn` 与代理钩子源码 `hooks.c` 封装进**单个扁平 `.generic` 包**（如 `ysbin.generic`）。
- **按体积冻结底稿**：独立脚本包（几 MB）可直接冻结；合并单大包仅冻结受影响 `.ybn`、元数据表（`ysc.ybn`/`yst_list.ybn`/`ysl.ybn`/`yscfg.ybn`）与 `exportArchiveMeta()` 轻量 JSON，原大包路径记入工程知识「本地路径」（生成 `update1.ypf` 无需读取原大包）。
- **严禁共享字体入包**：绝不把 21 MB `LGBaseFont-*.ttf` 塞进 `.generic`，导出时从只读 `ws.fontsDirectory` 现场校准生成 `LGBaseFont-YR.ttf`。

# 原稿与条目

- **角色查找键与显示名**：对白行首常见 `【角色键】正文` 或 `角色名「正文」`，已登记角色保留原查找键，只译 `es.CHAR.NAME` 显示名；拆行独占 `WORD` 的角色键结合相邻指令识别保留；同名不同键结合上下文消歧。
- **复合表达式与 `_` 聚合**：
  - 存档槽、历史选项前缀、多字面量弹窗经 `scanTlvLiterals()` 逐个提取可见字面量并注明前后变量位置；日期格式串（如 `!Y年!M月!D日 !H時!F分`）保留全部 `!` 占位符。
  - 连续 `WORD` 间穿插的 `_`（`EF F0` 换行、`EF F2`/`EF F3` 控制、`{P}` 玩家名等）分类聚合为整句提取；写回时原字节保留 `_` 参数，严禁在无 `WORD` 槽位的连续 `_` 间凭空插字，也严禁把原本非空的 `WORD` 槽位压为空串（`buildYstb()` 会拒绝以防破坏跳转锚点）。
- **注音、外字与编码**：核对主定义 `RUBY` 定界符（`《正文／注音》` 或 `≪正文／注音≫`）与 `es.GAIJI.MARK.SET` 外字映射（如 `"Ω"` 映射图标）并配置 `text-preserve`；全线采用 SJIS 隧道编码，使用自然目标语言，无需为 `CP932` 改繁体或生造妥协词。

# 翻译后检查

译文写入后，对**全部待写回条目**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|注音定界符冲突|若原游戏 `RUBY` 为 `《正文／注音》`，剥离合法注音后扫描残留 `《` / `》`|普通书名号改写为 `『』`，防引擎吞字或排版错乱|
|引号与控制字符|检查 `M` 字面量无同种未转义 ASCII 引号（`"`/`'`）及 `\r`/`\n`/`\0`|改为全角引号 `“`/`”`，清除非法换行与空字符|
|占位符与非空槽位|核对 `{P}`、`{BR}` 数量顺序，确认无非空 `WORD` 槽位被压成空串|微调语序或保留前置标点，严禁空写原非空槽位|
|外字与符号保真|核对 `es.GAIJI.MARK.SET` 外字标记与伏字符号（如 `●`）|按原标记恢复|
|隧道编码与字体覆盖|用 `createSjisTunnel()` 试编全量译文确保无非 BMP 字符；用全字符集试跑 `verifyCalibratedTtf(..., { familyName: "LGBaseFontYR", requiredChars })`|非 BMP 字符替换为 BMP 等价符；确保 `cmap` 0 缺字|

# 写回与验证

## 1. 增量包优先与独立只读门禁

1. **编码、字体与增量包重建**：脱离 `work/` 仅凭 `.generic` 材料与 `ws.fontsDirectory` 源字体独立生成：
   - 经 `createSjisTunnel()` 编码全部译文（含 `yscfg.ybn` 标题）并导出静态隧道表头；
   - 经 `calibrateTtfFont(srcFont, { familyName: "LGBaseFontYR" })` 生成 `LGBaseFont-YR.ttf`；
   - 默认调用 `buildUpdateYpf()` 生成 `update1.ypf`（放原脚本包同级，如根目录或 `pac/`）；仅实测不加载 `update1.ypf` 时改用 `writeYpf()` 无损重封原脚本包。
2. **独立只读门禁**（直接读落盘产物）：
   - `verifyYpf()` 校验目录闭合、文件名哈希、载荷校验、解压尺寸与恢复区（重封原包时额外核对未改成员 SHA-256）；
   - `verifyYstb(newBuf, yscm, origBuf, patchedSet)` 断言 0 过期跳转偏移、0 越界、`cmd`/`line` 与非目标参数零变动，并确保零改动往返（`buildYstb(parsed)` 与原字节逐字节一致）；
   - `verifyCalibratedTtf(outFont, { familyName: "LGBaseFontYR", requiredChars })` 断言校验和、族名、垂直度量与 0 缺字。

## 2. 运行时兼容门禁与后台四处核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，确认主程序静态导入 `VERSION.dll`（极少数不导入时改选 `WINMM.dll`）并编译 32 位代理 DLL。

在独立游戏副本目录中按后台无打扰协议分别核验：

1. **窗口标题栏与顶部系统菜单**（无乱码、不卡隐藏窗）；
2. **标题画面与主菜单**（确认 `update1.ypf` 热覆盖生效）；
3. **剧情正文、说话人、注音与动态字体按钮**（命中 `LGBaseFontYR`、无缺字、无剃头/裁切）；
4. **设置页、确认弹窗（`MessageBoxA`）与主角名输入框（`IDD_YSI`，如有）**。

实机修复须经 `files.replaces` 回包固化后再脱离 `work/` 重建，严禁交付调试日志或测试存档。

# 交付说明

每次交付都明确说明安装方式、放置位置与配套关系：

- 交付产物扁平放在译文根目录；安装前先备份原游戏目录，按原相对路径复制交付物（`update1.ypf` 放原脚本包同级，`version.dll` 与 `LGBaseFont-YR.ttf` 放主程序 `.exe` 同级）。
- 明确强调 **`update1.ypf`（或重封脚本包）、`version.dll` 与 `LGBaseFont-YR.ttf` 必须配套一起放置**，**无需安装系统字体、无需挂载日语转区（LE/LR）**，直接双击原主程序即可运行。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|采用增量包 `update1.ypf` 交付|原游戏主包保持不变，卸载汉化只需移除 `update1.ypf`、`version.dll` 与 `LGBaseFont-YR.ttf`|
|因构建不支持增量包而重封了原脚本包|说明须覆盖原脚本包并保留其余未改 `.ypf` 与运行依赖|
|因用户明确拒用代理 DLL 而止损降级|明示无 DLL 方案无法解决原生标题/菜单/弹窗、非 ASCII 目录只读检测与自由输入，且依赖特定系统代码页与手动装字|
|受环境限制未完成全部四处界面实机核验|如实区分已实机核验与仅静态校验的范围|
|存在未处理的贴图文字、视频字幕或原样保留的查找键|说明这些区域保持原文|
