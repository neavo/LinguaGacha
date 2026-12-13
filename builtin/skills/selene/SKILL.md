---
name: selene
description: 翻译、审校、分析、修改 Selene 引擎游戏前必须加载
---

内置解析器不识别 Selene / Selene-Lue 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。Selene 是 C++ DirectX 9 框架，统一了 `KCAP` 归档（`.Pack`）、离线 `SFF` 位图字库与 Win32/D3D9 外壳，但剧本与界面格式随作品自定义。编码分流、SFF 重绘与内嵌 TTF 移植、EXE `.reloc` 池化写回及 D3D9/DirectInput 实机排障按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 目录定位与资产识别

典型 Selene 目录包含 `Selene.dll`、一个或多个 `.Pack` 归档，以及可选的 `Plugin/Shader/*.ssp`、`Plugin/Sound/*.ssp`、`Ayame.dll`、`Log.html` 与外置说明书。统一用 `isKcap()` 按 `KCAP` 魔数确认真实归档，并用 `readKcap()` 自动识别 80 字节（早期明文目录）与 84 字节（Beta 1.0.5～1.0.8，含末尾加密标记 `flag`）两代结构。

必须排查全部潜在文本载体，**严禁只扫描 `.Pack` 或说明书即认定提取完成**，也不得以「只导出网页阅读页」代替可运行的游戏内汉化（除非用户明确仅要求参考译文）：

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|`.Pack`（`KCAP` 归档）|根目录 `data.Pack`、`d.Pack`、`*_Data.Pack` 等|解析目录后排查脚本、数据表与字体；**扩展名为 `.TXT` 的成员可能是二进制关卡数据**，须先检字节头排除二进制|
|主程序 `.exe`|根目录游戏主程序（`.rdata` 等只读段）|许多作品将菜单、加载提示、窗口标题、招式说明乃至全部剧情硬编码在 `.exe` 中，必须系统排查显示字符串与引用|
|独立资源 DLL|如设置对话框 `Dialog.dll`（纯 `.rsrc` 模板）|检查 Win32 `DLGTEMPLATE`/菜单/字符串表（常为 `UTF-16LE`），确认是否由主程序或配套设置启动器加载|
|外置说明与 HTML 手册|根目录或子目录 `.txt`、`*.htm(l)`|纯 `.txt` 核验解码后按内置文本导入；Shift_JIS HTML 按 `generic-package` 封装并核对目录展平后的相对链接|
|运行库、插件与媒体|`Selene.dll`、`Ayame.dll`、`*.ssp`、`Log.html`、配置 `.dat`/`.bin`、图片与音视频|DLL 与 `.ssp` 内含大量引擎诊断与 DirectX 报错，一律排除；图片内文字与媒体默认保留原样|

## 加密归档解密策略

按三层递进处理 `.Pack` 成员：

1. **明文直读**：80 字节目录或 84 字节目录中 `flag === 0` 的成员直接用 `readKcapEntry(archive, entry)` 读取。
2. **静态口令派生流**：84 字节加密成员（`flag !== 0`）优先在主程序调用 `SetRootPath` 处查找口令（不足 8 字节时引擎回退默认口令 `Selene.Default.Password`），调用 `deriveKeystream(password)` 派生 64 KiB 密钥流解密。
3. **动态口令兜底**：若口令在主程序内动态拼接难以静态定位：
   - 需解密包内文本时，利用 64 KiB 周期 XOR 特性，在未压缩 32bpp `TGA` 透明区或静音 `WAV` 等连续 65,536 字节全零明文块上调用 `recoverKeystreamFromZeroBlock()` 无损恢复密钥流；
   - 仅需替换字库等少数成员而无需解密其他资源时，调用 `writeKcap(archive, replacements, { mode: "append", encrypt: false })` 走 `flag = 0` 明文通道，免解密全包。

## 字体渲染路径与排除边界

导入前必须同时核实以下两项：

- **字体渲染路径与多字库分工**：
  - 区分「离线 `.SFF`（`SFF\0` / `FFS\0`）+ `.TGA`/`.PNG` 位图字库」与「无 `.SFF`、包内放 `.TTF`/`.OTF` 走 `AddFontResourceA`/`GetGlyphOutlineA` 动态渲染」，不可未查实就假设存在 `.SFF` 或直接照搬字体名替换。
  - 同一 `.Pack` 内常并存多套 `.SFF`（正文、菜单、大字号站名、纯数字仪表盘）或多份 `.TTF`/`.OTF`（含纯英文装饰字体），须逐一核对各自服务的文本范围，仅修改实际承载译文的字库。
- **不可译边界**：排除 `Selene.dll`/`Ayame.dll`/`*.ssp` 诊断信息、主程序调试日志/断言/开发编辑器文案、格式化调试串、资源与脚本关键字、硬编码字体族名及制作人员/CV 署名。

# 导入准备

## 底层原语与自包含打包

全部确定性 `KCAP` 与 `SFF` 读写、码位分配和独立校验一律使用本技能的两份零外部依赖 ESM 模块（**两文件互不 `import`**，按需拷贝即自包含；禁止手写第二套 CRC32、有符号 MT19937 或 SFF 解析逻辑）：

- [scripts/kcap.mjs](scripts/kcap.mjs)：所有 Selene 作品必用。
- [scripts/sff.mjs](scripts/sff.mjs)：仅含 `.SFF` 位图字库的作品按需使用；无 `.SFF` 作品无需导入或拷入包内。

从 `read_skill` 返回的 `base_url` 复制所需模块到工作目录，封包时随写回脚本一并拷入 `.generic` 包：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(new URL("scripts/kcap.mjs", base_url), "work/pkg/kcap.mjs");
// 仅当目标游戏使用 .SFF 位图字库时一并复制：
await copyFile(new URL("scripts/sff.mjs", base_url), "work/pkg/sff.mjs");
```

两份原语模块的导出职责如下：

|模块|导出接口|用途与硬约束|
|---|---|---|
|`scripts/kcap.mjs`|`isKcap`、`readKcap`、`findKcapEntry`、`crc32`|按魔数判包并自动识别 80B/84B 目录，校验 `nameCrc32` 升序闭合；返回的 `archive` 持有原始 `buf`|
|`scripts/kcap.mjs`|`deriveKeystream`、`recoverKeystreamFromZeroBlock`、`xorWithKeystream`、`readKcapEntry`|按引擎有符号 MT19937 派生或由 64 KiB 全零块恢复密钥流；`readKcapEntry(archive, entry, keystream?)` 安全读取成员明文|
|`scripts/kcap.mjs`|`writeKcap`、`verifyKcap`|`writeKcap(archive, replacements, options?)` 支持 `repack`（紧凑重封，零改动逐字节一致、等长改写零位移）与 `append`（保留原前缀局部追尾）；84B 默认 `encrypt: false` 走明文 `flag = 0`；`verifyKcap` 独立校验二分序、CRC32、无重叠与未改成员一致|
|`scripts/sff.mjs`|`parseSff`、`buildSff`、`verifySff`|统一读写初代 `SFF\0` 与二代 `FFS\0` 位图字库；强拦带扩展名贴图名、空矩形、越界坐标、缺字与同页矩形重叠|
|`scripts/sff.mjs`|`getFfsCodeTable`、`getSffV1CodeTable`、`extractLutFromSeleneDll`、`allocateSffSlots`|内置零误差二代码表与初代实证安全区（`0..3644`），未知变体可从 `Selene.dll` 自动提取；为译文分配避开系统槽、`0x8140` 与 `0x5C` 的伪 CP932 双字节槽位|

## 分包与底稿冻结

- **强耦合资产合并单包**：主程序 `.exe` 与 `.Pack` 共用自定义字库编码映射时（无论文本在 `.Pack` 还是在 `.exe`），两者**必须封装在同一个 `.generic` 包中**并同批次生成，防止译文与字库失步；包名使用扁平路径（如 `game.generic`）。
- **免携 `Selene.dll`**：`sff.mjs` 已内置零误差码表，无需只为查表将 `Selene.dll` 塞入 `.generic` 包。
- **按体积冻结与依赖声明**：超大 `.Pack` 不便整包入库时，仅冻结受影响成员并将原大包本地路径记入 `project-knowledge.md`「本地路径」；按需使用的 Python 依赖（`Pillow`、`fonttools`、`pefile`）随包声明版本。
- **防磁盘源污染**：始终以 `.generic` 冻结原件为唯一写回基线，不假设原游戏目录未被早期测试补丁覆盖。

# 原稿与条目

## 编码分流与私有定位

- **自绘文本与原生 Win32 文本分流**：游戏内自绘文本（SFF 或内嵌 TTF）与走 `CreateWindowExA`/`SetWindowTextA`/`MessageBoxA` 的窗口标题、系统弹窗，必须通过私有字段显式分流，严禁混用同一编码写回；分流规则见 [runtime-compat.md](references/runtime-compat.md)。
- **容量与结构元数据**：
  - 原地定长覆写条目（EXE 定长槽、`Dialog.dll` 模板、定长二进制表）必须记录偏移与容量上限（字节数或 UTF-16 码元数）。
  - 含自定义控制符（换行、分页、颜色标签、等待指令、对齐空格与 `□`/`■` 滑块占位）的条目，在私有字段保留原始版式骨架或行内标签，确保写回不破坏控制流。
- **字符步进分流**：
  - 游戏文本循环硬编码按 **2 字节步进**时，标注在定位与检查中，保持 `allocateSffSlots()` 默认 `passthroughAscii: false` 将全部字符映为双字节。
  - 正文混排半角数字/英文或 `<BR>`/`<FC#...>` 等 ASCII 标签且引擎按常规 Shift_JIS 步进时，显式传入 `passthroughAscii: true`。
- **磁盘文件名保真**：手册与说明中引用磁盘实体文件（如配置启动器或主程序名）的片段保留原名，不得误译为不存在的路径。

# 翻译后检查

译文写入后，对**全部将写回的条目**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|定长槽与行宽分页|按目标写回编码核对全部定长槽字节/码元长度，核对剧情单行字数与每页行数上限|审校收短超限译文或按游戏行宽重建折行，严禁静默截断|
|原地复写槽位上限|采用 `reuseExistingSlots: true` 复写小字库时，统计整组译文去重字符数并与可用安全槽数比对|超限时精简字种或改走重建图集扩容；冒烟测试须整组替换，防中日混排虚高字种|
|双轨编码覆盖|自绘文本用 `allocateSffSlots().encode()` 试编；原生窗口标题/弹窗按目标系统编码（如 `GBK`）或短槽纯 ASCII 试编|修正不可编码字符；写回遇未映射字符直接抛错，严禁静默变 `?`|
|控制符、步进与保留符号|核对自定义标签、占位符、滑块/光标符号（`□`/`■`/`＞`）及 2 字节步进约束|恢复丢失或错位控制符，将违规半角字符改为合法映射或全角等价符|
|配套 HTML 手册|核对改写 `UTF-8` 后的声明与定位偏移（原无 `<meta charset>` 时补注声明），检查本地图片、样式、页面链接与磁盘文件名|补注声明、修正偏移与目录展平断链，恢复被误译的磁盘文件名|

# 写回与验证

## 1. 重建与独立机械核对

1. **双往返与独立重建**：封包前验证零改动往返逐字节一致与代表中文样例往返；正式交付脱离既有 `work/`，仅凭 `.generic` 冻结底稿与写回脚本独立生成成品。
2. **归档写回策略**：经 `writeKcap(archive, replacements, options)` 生成 `.Pack`——常规紧凑重封用默认 `mode: "repack"`；超大加密包仅改少数成员时用 `mode: "append"`。84 字节包默认 `encrypt: false` 走明文 `flag = 0` 通道，仅当实测构建要求保加密时传入 `encrypt: true` 与 `keystream`。
3. **独立只读校验**（直接读落盘产物，不复用写回中间态）：
   - 对每个改写的 `.Pack` 调用 `verifyKcap(outBuf, origBuf, { expectedChangedNames })`，断言目录二分序、CRC32、无重叠及全部未改成员逐字节一致。
   - 含 `.SFF` 时对每个改写字库调用 `verifySff(sffBuf, { textureSizes, expectedSlots })`，断言贴图名无扩展名、0 缺字、0 共享冲突、0 越界与重叠，并**从最终落盘 `.Pack` 逆向解出 `.SFF` 与图集拼出译文字图预览**，经 `ws.emitImage` 肉眼确认无笔画/描边裁切与底图残边（不可用系统字体模拟替代）。
   - 修改 `.exe` 或 `Dialog.dll` 时回读全部目标文本，确认非目标区域零污染。

## 2. 运行时兼容门禁

静态校验通过仅说明二进制结构完好，不代表游戏能在目标系统正确渲染中文或稳定启动。凡涉及以下任一场景，**写回前必须读取 [runtime-compat.md](references/runtime-compat.md)** 并落实对应约束：

- 跨代码页本地化（如日文转简体中文）且存在窗口标题、弹窗或资源对话框；
- 重建 `.SFF` + `.TGA`/`.PNG` 位图字库（含描边、半角窄格与系统槽保护）；
- 无 `.SFF`、需改写包内 `.TTF`/`.OTF` 字体供游戏动态渲染；
- 主程序 `.exe` 文本超原定长槽，需经 PE `.reloc` 池化重定位。

## 3. 独立副本实机核验与诚实边界

在独立游戏副本目录中按 [runtime-compat.md](references/runtime-compat.md) 的 D3D9/DirectInput 排障协议启动测试，分别核对：

1. **窗口标题栏与独立设置窗**（如 `Dialog.dll` 窗口无乱码、控件无截断）；
2. **启动加载、标题与游戏内菜单**（未因字体度量越界崩溃，菜单与光标/高亮正常）；
3. **正文对白与核心游玩界面**（中文字形、描边、换行与分页正常）。

- **严禁将静态回读或离线字图预览冒充实机通过**：受 D3D9 窗口遮挡、DirectInput 按键限制或环境约束未能拍到部分实机画面时，须如实区分「已实机确认」与「仅完成离线字图/静态校验」，并在交付说明中披露。
- **实机修复须回包固化**：实机核验修复标题乱码、描边裁切或崩溃后，将修订后的写回脚本与条目经 `files.replaces`（继承已有译文）提交回工程，再脱离 `work/` 独立重建交付物。

# 交付说明

每次交付都明确说明安装方式与配套关系：

- 交付产物扁平放在译文根目录；安装前先备份原游戏目录，将产物复制到原游戏对应位置覆盖同名文件，保留未改动运行依赖（`Selene.dll`、`Plugin/`、音频库与配置数据等）。
- 主程序 `.exe` 与 `.Pack` 共用自定义字库编码映射时，必须明确强调**两者须配套一起覆盖**，不可只替换单个文件。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|窗口标题或系统弹窗按特定系统代码页（如简体中文 `GBK`）写入|说明在对应中文系统下直接运行即可，无需转日区启动|
|未完成全部界面的实机画面核验（如受 DirectInput 或窗口遮挡限制）|如实列出已实机验证与仅完成离线字图/静态校验的范围，提示首次运行核对未验界面|
|存在未处理的贴图内文字、音视频或保留原样的调试菜单/署名|说明这些区域保持原文|
|附带了汉化后的 HTML 手册或自述文档|说明手册入口文件及配套图片/样式需同目录放置或与原目录合并|
