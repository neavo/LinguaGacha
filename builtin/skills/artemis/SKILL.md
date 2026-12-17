---
name: artemis
description: 翻译、审校、分析、修改 Artemis Engine 游戏前必须加载
---

内置解析器不识别 Artemis Engine 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 `pf2` / `pf6` / `pf8` 三代归档及两类脚本载体（旧代 `CP932` `.iet` 与现代 `UTF-8` `.ast`/`.lua`/`.tbl`），全代默认走「**原生 `CHARSET = UTF-8` + 同包全覆盖 Pan-CJK 复用或单槽替换 `LGBaseFont` + 零代理 DLL 免转区**」路线。

跨代码页通用原则、应用字体铁律与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；Artemis 专属 `UTF-8` 升级细则、`.rft` / `_font_cache` 排雷、三代零 DLL 免转区矩阵及实机抓图协议按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 目录定位、归档识别与全卷合并

枚举根目录及全部 `.pfs`/`.pfs.<NNN>` 分卷，**禁止按 `Rev.` 版本号或年份猜测归档魔数与脚本代际**。统一用 `isPfs()`、`readPfs()`、`mergePfsVolumes()` 按 `.pfs` → `.000`～`.998` 递增合并虚拟文件视图，记录生效卷、跨卷覆盖与非 ASCII 成员路径：

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|主包与递增分卷|根目录 `<主程序名>.pfs` 或 `root.pfs` 及 `.pfs.000`～`.998`|先全卷合并再提取；漏改高号补丁卷会导致实机不生效；遇未知魔数（如 `pf0`/`pf1`/`pf3`）先核实格式|
|外置说明与手册|根目录 `.txt`、`.html`（多为 `CP932`）|纯 `.txt` 核验后按内置文本导入；`.html` 单独封装|
|运行库、媒体与存档|`d3dcompiler_47.dll`、`iarsys64.dll`、`movie/`、`savedata/`、图片、音视频、`.sli`/`.hlsl`|默认原样保留|

## 启动链路与两类脚本载体

从合并后的 `system.ini` 读取 `[WINDOWS]` 下的 `BOOT` 与 `CHARSET`（缺省 `SHIFT_JIS`），顺启动链路确认脚本家族：

- **IET 家族（常见 `pf2`/`pf6`）**：剧情在 `scenario/*.iet`/`.txt`/`.csv`，宏与界面在 `system/*.iet`；先通读 `system/macro*.iet`、`chara*.iet`、`msg.iet`、`dialog.iet`，分清原生标签、行宏（如 `[&linetag prefix="#"]`）与自定义宏。
- **AST / Lua 家族（常见 `pf8`）**：`system/first.iet` 仅作胶水；核心剧情在 `.ast` Lua 表（扁平数组或 `astver = 2.0` 的 `text.ja`/`select.ja`），UI/曲名/字体表在 `.tbl`/`.lua`，少量静态弹窗可能编译为 `.asb`（`ASB\0`）。
- **包内混合编码读取**：即使声明 `CHARSET = UTF-8` 也常残留 `CP932` 辅助文件（如 `script.ini`、`pc\uit\dialog.ipt`），一律采用「严格 `UTF-8` 优先，失败回退 `CP932` 并记录原编码」。

## 可译文本与不可译参数边界

|文本类别|典型载体与消费方式|提取与保护原则|
|---|---|---|
|正文与旁白|IET 非注释裸文本行；AST 对白串数组|连同行内插值与控制标签按完整语序提取|
|角色显示名|IET 宏内 `data="..."`/`t.name`/`表記="..."`；AST `name`|只译显示名，不动宏调用键或立绘/语音查找键；纯贴图角色名归未处理图像|
|剧情选项|IET 自定义选项宏（如 `[Select stext="..."]`）或 `[link]`；AST `select.ja`|先查 `msg.iet` 确认非屏外贴图选项（`[btn file="..."]`）|
|标题、提示与弹窗|IET `[caption]`/`[Hint]`/`[dialog]`/`g.gametitle`；Lua `notify`/`tag_dialog`；`.tbl`|追踪标题拼接链防重复；区分真 `[dialog]` 与按原文匹配贴图的伪弹窗宏（如 `dialog_disp`）|
|二进制 `.asb` 弹窗|`script.asb`/`ui.asb` 内嵌 `u32 + UTF-8 + \0` 串|严禁变长覆写；仅高频可见 UI 且可凑等字节长时原地替换，不可达 EOF 报错默认跳过|

一律排除：`//`/`/*...*/`/`--` 注释、`[debugprint]`/`e:debug`、`testmode.iet`、`[stop]` 后官方样例、跳转标号（`*スタッフロール`/`label`）、资源路径、Lua 内部状态键及 `[prohibit]`/`[indent]`（按需作为排版参数单独调整）。

# 导入准备

## 底层原语与自包含打包

全部 `pf2`/`pf6`/`pf8` 解析、多卷合并、打包重建与独立校验一律复用零外部依赖模块 [scripts/pfs.mjs](scripts/pfs.mjs)，封包时拷入 `work/pkg/`：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("artemis", "scripts/pfs.mjs"), "work/pkg/pfs.mjs");
```

|阶段|导出接口|用途与硬约束|
|---|---|---|
|识别与合并|`isPfs`、`readPfs`、`findPfsEntry`、`readPfsEntry`、`mergePfsVolumes`|校验目录与 `pf6`/`pf8` 尾表；合并 `.pfs` → `.000`～`.998` 并计算安全补丁后缀（**严禁分配 `.999`**）|
|构建与校验|`buildPfs`、`writePfs`、`verifyPfs`|`buildPfs` 按路径原始字节序构建增量补丁卷；`writePfs` 保留原物理顺序实现零改动往返并支持 `nameEncoding: "utf-8"` 索引迁移；`verifyPfs` 独立校验落盘产物|

## 分包与写回路线决策

全部受影响脚本、配置与字体合入**单个扁平 `.generic` 包**（绝不整包冻结数十至数百 MB 原主包或 `LGBaseFont-*.ttf`，原游戏目录记入工程知识「本地路径」）：

|写回路线|适用条件|冻结材料与产物形态|
|---|---|---|
|**路径 A：增量补丁卷**（默认首选）|① 原生 `UTF-8` 作品；② 原主包**无非 ASCII 成员路径**的旧代 `SHIFT_JIS` 作品|原生 `UTF-8` 仅冻结受影响脚本与字体；旧代升级 `CHARSET = UTF-8` 时，**将全部参与解析的脚本与 `system.ini`（含未改译文者）全量转无 BOM `UTF-8` 冻结并打入 `.pfs.<nextPatchExt>`**|
|**路径 B：主包重编 UTF-8 索引**|仅当旧代 `SHIFT_JIS` 主包**含非 ASCII 成员路径**|`.generic` 仍只冻结受影响文本、全量转码清单与字体；写回时读本地原主包经 `writePfs(..., { nameEncoding: "utf-8" })` 同步重编索引输出完整主包|

# 原稿与条目

- **结构化定位**：记录成员路径 + 精确偏移或 AST/表路径，严禁靠「含日文正则」自举回读。
- **老代纯 ANSI 标题与弹窗分流**：主程序仅导入 `SetWindowTextA`（无 `SetWindowTextW`）时，将 `[caption]` 与游戏内共享标题变量（`g.gametitle`）拆分为独立条目并标明写回编码。
- **角色查找键、注音与表达式**：IET 保留宏调用键；AST/Lua 改说话人时在 `voice.name`、立绘头像表（如 `scr.face[nm]`）、存档裁切表（如 `char.ipt`）保留原日文键并追加译名键；剥离普通读音 `[ruby]`/`{"ruby"}` 合句，仅双关/异读保留并同步翻译；`$表达式` 仅替换字符串字面量，保护 `[rt]`/`[r]`/`[rp]`/`[p]`/`[wt]`/`[br]`/`[print]`/`{"rt2"}`/`{"exfont"}` 等控制标记。

# 翻译后检查

译文写入后，对**全部待写回条目（含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|编码与 ANSI 控件|校验全量脚本无损编为无 BOM `UTF-8`；老代纯 ANSI `[caption]`/`[dialog]` 单独按目标系统代码页（如 `GBK`）校验并避开尾字节 `0x5C`|修正不可编码字符，严禁静默变 `?`|
|标签、引号与注音|核对 IET `[...]`/`$表达式` 与 Lua/AST 引号闭合；确认无残留假名注音且角色双键表 100% 一致|恢复控制标记，清除残留振假名，统一分歧译名|
|全样式字体 `cmap` 覆盖|遍历 `fontdefault`/`msg.iet`/`.tbl` 全部实际绑定样式字体核对 `cmap` 0 缺字（简繁中均不得沿用原附日文字体）|优先重绑同包内 100% 覆盖 Pan-CJK 字体；否则仅替换实际绑定槽为 `ws.fontsDirectory/LGBaseFont-Regular.ttf`|
|字节长度耦合与禁则|旧代升 `UTF-8` 时全局搜 `system="length"`（按 UTF-8 字节计数，汉字 3B）；核对 `[prohibit]`/`prohibit_head`/`prohibit_foot` 标点与长句折行|修正长度换算系数或上限钳位；补齐中文禁则标点|

# 写回与验证

## 1. 重建与独立只读门禁

封包前验证零改动逐字节往返与中文样例往返；正式交付脱离 `work/` 独立生成成品，对落盘产物执行只读门禁：

- `verifyPfs()` 校验目录字节升序、尾表闭合、载荷无重叠与未声明成员零变动（显式传入 `expectedChangedNames`、`expectedAddedNames`、`expectedDeletedNames`；补丁卷后缀须在 `.000`～`.998` 且大于原最高常规分卷号）；
- 现代 `AST`/`Lua`/`TBL` 用 Lua 解析器（如 `@lg/npm` `luaparse`）确认零语法错；从落盘 `.pfs*` 解出替换字体复验 `cmap` 0 缺字。

## 2. 运行时兼容门禁与独立副本实机核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，落实 `UTF-8` 升级约束、`.rft`/`_font_cache` 排雷与三代零 DLL 免转区策略。

在独立游戏副本目录**免转区直启**，清空测试 `savedata/` 开新档，核对：① 启动无 `PFS <NG>` 且标题栏无乱码/越界串；② 对白与姓名框无缺字、字号比例正常（未锁死注音字号）、姓名底图与折行无溢出；③ 选项、提示与原生 `[dialog]` 无报错无乱码。实机修复须经 `files.replaces` 回包固化后再独立重建。

# 交付说明

每次交付都明确说明安装方式与免转区启动方法：

- 交付产物扁平放在译文根目录；备份原游戏目录后覆盖或并入。
- **路径 A（增量补丁卷，默认）**：将 `<主包名>.pfs.<NNN>` 复制到游戏根目录（不覆盖原大包，卸载只需删除补丁卷）。
- **路径 B（重封主包）**：将完整主包覆盖原主包。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|中期 32 位构建且原主程序为日文名、原主包非 `root.pfs`|保留原日文 EXE 名，将主包与全部分卷前缀同步命名为 `root.pfs` / `root.pfs.<NNN>` 即可免转区直启|
|中期 32 位构建（路径含非 `CP932` 简体字会报 `<NG>`）|提示游戏放纯英文或无表外简体字目录，免转区双击运行，**切勿挂日语转区（LE/LR）**以免标题双重转码乱码|
|老代纯 ANSI 构建且标题/弹窗按目标代码页写入|说明在对应中文系统下免转区直接运行即可|
|修改了 `msg.iet` 等字体或文本框排版参数|提示旧存档会序列化旧字体布局，建议开新档生效|
|存在未处理的贴图文字、跳过的 `.asb` 兜底报错或外置说明|说明保持原文的范围及外置说明替换位置|
|受环境限制未完成全部界面实机核验|如实区分已实机确认与仅静态校验的范围|
