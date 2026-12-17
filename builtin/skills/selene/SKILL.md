---
name: selene
description: 翻译、审校、分析、修改 Selene 引擎游戏前必须加载
---

内置解析器不识别 Selene / Selene-Lue 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。Selene 是 C++ DirectX 9 框架，统一了 `KCAP` 归档（`.Pack`）、离线 `SFF` 位图字库与 Win32/D3D9 外壳，剧本与界面格式随作品自定义。默认走「**`LGBaseFont` 重绘离线 `SFF/FFS` 位图字库（或无 SFF 时保留原字体壳移植 `LGBaseFont` 轮廓）+ 双轨分离原生 Win32 文本（零 DLL）**」路线，面向简体中文 Windows（`ACP = 936`）免转区直启。

跨代码页通用原则与排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；Selene 专属编码分流、`SFF` 重绘、内嵌 TTF 轮廓移植、EXE `.reloc` 池化及 D3D9/DirectInput 排障细则按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 目录定位与资产识别

典型目录含 `Selene.dll`、一个或多个 `.Pack` 归档及可选 `Plugin/`、`Ayame.dll`、`Log.html` 与外置说明。统一用 `isKcap()` 按 `KCAP` 魔数确认归档，并用 `readKcap()` 自动识别 80B（明文目录）与 84B（含末尾加密标记 `flag`）两代结构。

必须排查全部潜在文本载体，**严禁只扫 `.Pack` 或说明书即认定完成**：

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|`.Pack`（`KCAP` 归档）|根目录 `data.Pack`、`d.Pack`、`*_Data.Pack` 等|排查脚本、数据表与字库；**扩展名为 `.TXT` 的成员可能是二进制关卡数据**，先检字节头排除二进制|
|主程序 `.exe`|根目录游戏主程序（`.rdata` 等只读段）|许多作品把菜单、加载提示、窗口标题、招式说明甚至全部剧情硬编码在 `.exe` 中，须系统排查|
|独立资源 DLL|如设置对话框 `Dialog.dll`（纯 `.rsrc` 模板）|检查 Win32 `DLGTEMPLATE`/菜单/串表（常为 `UTF-16LE`），确认是否被主程序或设置器加载|
|外置说明与手册|根目录或子目录 `.txt`、`*.htm(l)`|纯 `.txt` 核验解码后按内置文本导入；Shift_JIS HTML 单独封装并核对目录展平后的相对链接|
|运行库、插件与媒体|`Selene.dll`、`Ayame.dll`、`*.ssp`、`Log.html`、配置 `.dat`/`.bin`、媒体|DLL 与 `.ssp` 诊断报错一律排除；贴图文字与媒体默认保留原样|

## 加密归档三层解密策略

1. **明文直读**：80B 目录或 84B 目录 `flag === 0` 成员直接经 `readKcapEntry(archive, entry)` 读取。
2. **静态口令派生流**：84B 加密成员（`flag !== 0`）优先在主程序 `SetRootPath` 调用处找口令（不足 8B 回退 `Selene.Default.Password`），经 `deriveKeystream(password)` 派生 64 KiB 密钥流解密。
3. **动态口令兜底**：口令动态拼接难以定位时——需解密包内文本可在未压缩 32bpp `TGA` 透明区或静音 `WAV` 的连续 65,536 字节全零明文块上调 `recoverKeystreamFromZeroBlock()` 无损恢复密钥流；仅替换字库等少数成员时调 `writeKcap(..., { mode: "append", encrypt: false })` 走 `flag = 0` 明文通道免解密全包。

## 字体渲染路径与排除边界

- 区分「离线 `.SFF`（`SFF\0`/`FFS\0`）+ `.TGA`/`.PNG` 位图字库」与「无 `.SFF`、包内 `.TTF`/`.OTF` 动态渲染」；同一 `.Pack` 常并存多套字库（正文、菜单、仪表盘、纯英文装饰字），仅修改实际承载译文的字库。
- 排除 `Selene.dll`/`Ayame.dll`/`*.ssp` 诊断、开发调试日志、脚本关键字、硬编码字体族名及 CV/制作人员署名。

# 导入准备

## 底层原语与自包含打包

全部确定性 `KCAP` 与 `SFF` 读写、码位分配和校验复用两份零外部依赖 ESM 模块（两文件互不 `import`，按需拷贝）：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("selene", "scripts/kcap.mjs"), "work/pkg/kcap.mjs");
// 仅当目标游戏使用 .SFF 位图字库时一并复制：
await copyFile(ws.skillPath("selene", "scripts/sff.mjs"), "work/pkg/sff.mjs");
```

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./kcap.mjs`|`isKcap`、`readKcap`、`findKcapEntry`、`crc32`、`deriveKeystream`、`recoverKeystreamFromZeroBlock`、`xorWithKeystream`、`readKcapEntry`、`writeKcap`、`verifyKcap`|自动识别 80B/84B 目录并校验 `nameCrc32` 升序；`writeKcap` 支持 `mode: "repack"`（紧凑重封，零改动逐字节一致）与 `mode: "append"`（局部追尾），84B 默认 `encrypt: false`（仅实测要求保加密时传 `encrypt: true` 与 `keystream`）|
|`./sff.mjs`|`parseSff`、`buildSff`、`verifySff`、`getFfsCodeTable`、`getSffV1CodeTable`、`extractLutFromSeleneDll`、`allocateSffSlots`|统一读写 `SFF\0` 与 `FFS\0`；强拦带扩展名贴图名、空矩形、越界与重叠；为译文分配避开系统槽、`0x8140` 与 `0x5C` 的伪 CP932 槽位|

## 分包与底稿冻结

- **强耦合资产合并单包**：主程序 `.exe` 与 `.Pack` 共用同一套自定义字库映射时，必须封装在**单个扁平 `.generic` 包**（如 `game.generic`）同批生成，防译文与字库失步。
- **免携 `Selene.dll` 与共享字体**：`sff.mjs` 已内置零误差码表；绝不把 `LGBaseFont-*.ttf` 或超大 `.Pack` 整包塞进 `.generic`（超大包仅冻结受影响成员并将本地路径记入工程知识）；随包声明按需使用的 Python 依赖版本（`Pillow`、`fonttools`、`pefile`）。

# 原稿与条目

- **自绘文本与原生 Win32 分流**：自绘文本（SFF 或内嵌 TTF）与走 `CreateWindowExA`/`SetWindowTextA`/`MessageBoxA` 的标题/弹窗必须显式分流，严禁混编。
- **容量与步进元数据**：定长覆写条目（EXE 定长槽、`Dialog.dll` 模板、定长表）记录偏移与容量上限；保留自定义控制符与 `□`/`■` 滑块骨架；硬编码 2 字节步进循环保持 `passthroughAscii: false`，混排半角或 ASCII 标签时传 `passthroughAscii: true`。
- **实体文件名保真**：手册中引用的磁盘实体文件名保持原名。

# 翻译后检查

译文写入后，对**全部待写回条目**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|定长槽与行宽分页|按目标编码核对定长槽字节/码元长度与剧情每行/每页上限|收短超限译文或重建折行，严禁静默截断|
|原地复写槽位上限|采用 `reuseExistingSlots: true` 时统计整组去重字种并与可用安全槽比对|超限时精简字种或改走重建图集扩容|
|双轨编码与字源覆盖|自绘文本经 `allocateSffSlots().encode()` 试编并校验 `LGBaseFont` `cmap` 0 缺字；原生标题/弹窗按目标系统编码（如 `GBK`）或短槽 ASCII 试编|修正不可编码字符，遇未映射字符直接抛错|
|控制符、步进与保留符号|核对自定义标签、占位符、滑块/光标符号（`□`/`■`/`＞`）及 2 字节步进|恢复丢失控制符，违规半角改为合法映射或全角等价符|
|配套 HTML 手册|核对 `UTF-8` 声明与目录展平后的相对链接、实体文件名|补注 `<meta charset>`，修复断链与误译文件名|

# 写回与验证

## 1. 重建与独立只读门禁

封包前验证零改动逐字节往返与真实中文样例往返；正式交付脱离 `work/`，仅凭 `.generic` 冻结底稿与 `ws.fontsDirectory` 源字体独立生成成品，再对落盘产物执行只读门禁：

- `verifyKcap(outBuf, origBuf, { expectedChangedNames })` 断言目录二分序、CRC32、无重叠与未改成员逐字节一致；
- 含 `.SFF` 时调 `verifySff(sffBuf, { textureSizes, expectedSlots })`，并**从落盘 `.Pack` 逆向解出 `.SFF` 与图集拼出译文字图预览**，经 `ws.emitImage()` 肉眼确认无描边裁切与底图残边；
- 修改 `.exe` 或 `Dialog.dll` 时回读目标文本并确认非目标区域零污染。

## 2. 运行时兼容门禁与独立副本实机核验

写回前**必须读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)**，落实编码分流、SFF/TTF 渲染铁律与 `.reloc` 原地池化约束。

在独立副本目录按 D3D9/DirectInput 排障协议启动测试，核对：① 标题栏与 `Dialog.dll` 设置窗；② 启动加载、标题与游戏内菜单（未因字体度量越界崩溃）；③ 正文对白、描边与分页。严禁以静态回读或离线拼图冒充实机通过；实机修复须经 `files.replaces` 回包固化后再脱离 `work/` 重建。

# 交付说明

每次交付都明确说明安装方式与配套关系：

- 交付产物扁平放在译文根目录；备份原游戏目录后按相对路径覆盖，保留 `Selene.dll`、`Plugin/` 等未改运行依赖。
- 主程序 `.exe` 与 `.Pack` 共用自定义字库映射时，明确强调 **两者必须配套一起覆盖**。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|窗口标题或弹窗按简体中文 `GBK` 写入|在简体中文 Windows（`ACP = 936`）直接双击运行即可，无需挂日语转区|
|受 DirectInput 或 D3D9 遮挡限制未完成全部界面实机核验|如实区分已实机核验与仅离线字图/静态校验的范围|
|存在未处理的贴图文字、音视频或保留原样的调试菜单/署名|说明保持原文的范围|
|附带了汉化后的 HTML 手册或自述文档|说明手册入口及配套资源放置位置|
