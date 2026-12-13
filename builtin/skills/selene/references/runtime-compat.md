本文提供 Selene / Selene-Lue 游戏的跨代码页编码分流、SFF/FFS 位图字库重绘、无 SFF 内嵌 TTF 轮廓移植、EXE `.reloc` 原地池化重定位及 D3D9/DirectInput 实机排障细则，配合主技能 [SKILL.md](../SKILL.md) 执行。

# 编码分流与默认无 DLL 原则

Selene 作品中不同界面走不同字符解码路径，**混用自绘文本与 Win32 原生文本编码是最高频的乱码根因**。写回前按消费路径分流：

|文本消费路径|底层解码机制|正确写回编码|常见翻车现象|
|---|---|---|---|
|离线 `SFF`/`FFS` 位图字库|引擎按 Shift_JIS 首字节查 `Selene.dll` 内部 128 KiB 静态表（**不依赖 OS ACP**）|经 `allocateSffSlots()` 映射为伪 CP932 双字节，同步重建 `.SFF` 与图集|直接写 GBK 或未建字图导致缺字、错字或方块|
|包内 `.TTF`/`.OTF` 动态渲染|主程序调 `IsDBCSLeadByte`（**走 OS ACP**）拆字，再调 `GetGlyphOutlineA` 按 `SHIFTJIS_CHARSET`（**走 CP932**）查字体 `cmap`|未在 CP932 直出的汉字映射到 **CP932/CP936 双边合法首字节区间 `0xE0..0xEA`**，同步改写内嵌字体 `cmap`|替身首字节落在非双边合法区导致拆字错位，或直换大度量字体触发崩溃|
|Win32 窗口标题与系统弹窗|`CreateWindowExA`、`SetWindowTextA`、`MessageBoxA` 直接走当前系统 `ACP`|直接按目标系统编码写入（简体中文 Windows 用 `GBK`）；容量极紧的短槽（如 4 字节）可写纯 ASCII|按 CP932 写入后在中文 Windows 下标题栏乱码|
|纯资源对话框（如 `Dialog.dll`）|Win32 `DLGTEMPLATE` 资源表原生为 `UTF-16LE`|按原码元上限原地写回 `UTF-16LE`，不足处右补半角空格（不改变模板总长）|超长写坏后续控件偏移或未补齐导致布局错乱|

- **默认不构建 32 位代理 DLL**：Selene 自绘正文受控于 `.SFF` 图集或内嵌 `.TTF`，原生标题与弹窗按目标系统编码或 ASCII 写回即可闭环，无需引入代理 DLL 的维护成本与杀软误报。仅当遇到无法在字库/编码层化解的硬编码 GDI 字体枚举失败或非 ASCII 路径故障时，才考虑代理 DLL 兜底。

# 路线 A：SFF / FFS 离线位图字库重建

## 1. 两代码表选取

`parseSff()` 与 `buildSff()` 统一处理初代 `SFF\0`（7,033 槽）与二代 `FFS\0`（9,362 槽），每条字形记录为 `{ page, ox, oy, x0, y0, x1, y1 }`：

- **二代 `FFS\0`**（Beta 1.0.5～1.0.8）：三版 `Selene.dll` 静态 LUT 逐字节一致，直接调用 `getFfsCodeTable()`。
- **初代 `SFF\0`**：`getSffV1CodeTable()` 覆盖已实证安全区 `0..3644`（含全部 2,965 个 JIS 一级汉字）；若需使用 `3645..7032` 或遇未知变体，用 `extractLutFromSeleneDll()` 从随附 `Selene.dll` 提取核对。

## 2. 重绘与写回 4 条铁律

通过 `@lg/uv` 调用 `Pillow`（配合宿主共享字体）栅格化字形，严格落实以下 4 条约束：

1. **贴图名严禁带扩展名**：`Selene.dll` 读取图集时会自动拼接 `"." + pExt`（如 `png`/`tga`）；写回 `Font_00.png` 会查找不存在的 `Font_00.png.png`（`buildSff()`/`verifySff()` 自动拦截）。
2. **保护系统槽、特判空格与槽区优先级**：
   - 默认保护 `0..364` 系统槽（ASCII、数字、存档时间戳符号、滑块 `□`/`■`），并排查原图集确认光标槽（如 `223` 的 `＞`）或硬编码固定字，传入 `allocateSffSlots()` 的 `preserveSlots` / `passthroughCodes`。
   - 全角空格 `0x8140` 由引擎硬编码特判且不在 LUT 中，不可分配为普通字形槽。
   - 新建/扩容字库时 `allocateSffSlots()` 优先分配标准 JIS 汉字区（避开假名/罫线与 `>= 0xF0` 外字区）；混排半角或 ASCII 标签且非 2 字节硬步进时传 `passthroughAscii: true`。
3. **重排网格必须新建透明底图**：重写或重排字形格前创建全新全透明画布（或精确清空旧字形矩形），禁止直接覆画在旧 TGA 上，防止格缝残留旧日文碎边。
4. **描边、半角窄格防裁切与 TGA 格式**：
   - 全角与半角字符均须校验 `getmask`/`getbbox` 非空（断言 0 缺字）。
   - 给窄格半角字符（如 `0`、`V`、`S`、`[`、`]`、`X`、`D`）加描边时，先在四周留足边距的临时画布绘制完整含描边字形，裁取 `getbbox()`，若超目标格则按 `min(cellW, bw) × min(cellH, bh)` 用 `LANCZOS` 等比缩放后居中贴回，消除 1 px 描边裁切。
   - 写回 32bpp `TGA` 保持无压缩顶行优先（`img_type = 2`、`desc = 0x28`），并核对 BGRA/RGBA 通道序与原图一致。

# 路线 B：无 SFF 的内嵌 TTF / OTF 动态渲染

当 `.Pack` 无 `.SFF` 但含 `.TTF`/`.OTF`，且主程序静态导入 `AddFontResourceA`、`CreateFontIndirectA`、`GetGlyphOutlineA` 与 `IsDBCSLeadByte` 时采用本路线（经 `@lg/uv` 调用 `fonttools`）：

1. **防范无越界检查堆崩溃（`0xc0000005`）**：部分作品按 `tmHeight`/`gmCellIncX` 分配 D3D9 纹理缓冲后，直接将 `GetGlyphOutlineA` 位图拷入 `LockedRect.pBits` 且**不做边界裁剪**；直接替换 `unitsPerEm`/`ascent`/`descent` 更大的中文字体会写穿堆内存导致闪退。
2. **保留原字体壳移植轮廓**：
   - 保留原日文字体的 `unitsPerEm`、`ascent`、`descent`、`usWinAscent`、`usWinDescent` 与 `name` 表（维持硬编码字体族名不变），并置位 `OS/2.ulCodePageRange1` 的 JIS 代码页位（`1 << 17`）。
   - 子集化老日文字体前将 `gasp`（及无需保留的 `GSUB`/`mort`/`vhea`/`vmtx`）加入丢弃列表，防止尾部多余字节触发 `fonttools` 解析崩溃。
   - 从宿主中文字体用 `DecomposingRecordingPen` 分解提取轮廓（防复合字形组件丢失）并缩放平移入原字体壳，尽量保留原字体的 ASCII 与标点字形。
   - **强断言全部注入字形满足 `0 <= xMin <= xMax <= unitsPerEm` 且 `descent <= yMin <= yMax <= ascent`**，更新 `hmtx` 并将原码位与双边安全替身码位（首字节 `0xE0..0xEA`，尾字节避 `0x5C`/`0x7F`）写入 `cmap`。

# EXE 硬编码文本与 PE `.reloc` 原地池化写回

按译文长度与 PE 结构选路：

- **译文全部不超原槽**：直接原地写回并以 `\0` 补齐，保持文件大小与无关字节零变化。
- **部分译文超原槽、总字节小于原池且 EXE 含完整 `.reloc` 表**：优先做**原地池化 Best-Fit 重定位**（免扩 PE 节区，保持原文件字节长度）：
  1. 用 `pefile`（经 `@lg/uv` 声明版本）解析重定位表，**仅以 `IMAGE_REL_BASED_HIGHLOW`（`type === 3`）为权威引用集**建立 `VA -> [file_offsets]` 反查表；**严禁全文件裸搜 VA 字节**，以免误改指令立即数。
  2. 确认所有待迁移条目均命中 `.reloc` 且无串内偏移指针；固定不迁池条目（如原地写 GBK 的窗口标题），清空其余原串区并**合并间隔 `<= 4` 字节的全零对齐填充区**组成连续 `arena`。
  3. 按译文字节长度降序 Best-Fit 放入 `arena`，统一更新全部引用处的 `VA`。
  4. **无污染回溯校验**：将新串与已改引用还原为原值，断言除合法复用的对齐零字节（原值恒为 `0x00` 且落在新分配串范围内）外，其余全部字节与原始 `.exe` 逐字节一致。

# D3D9 / DirectInput 实机排障协议

1. **原版对照、日志定位与隔离副本**：所有测试在 `work/` 独立副本运行（从原目录仅补齐 `Selene.dll`、`Plugin/` 等未改依赖），绝不污染原目录；遇闪退、黑屏或字库未生效时，优先查运行期生成的 `Log.html`（`CP932` 编码，含 `Direct3D` 错误与 `CFileManager::Load` 记录）并与未改原版同环境对照。最终交付目录不得夹带测试 `Log.html`。
2. **D3D9 抓图防黑白屏与遮挡**：
   - Selene 的 D3D9 窗口通常无 UIA 控件树，`PrintWindow` 或单窗直截常拍出全黑/全白客户区。
   - 确认前台可用时短暂置顶测试窗口，通过桌面全屏截图按窗口 `bounds` 裁剪核验；截图出现其他窗口遮挡时，绝不可当作游戏画面通过。
3. **DirectInput 输入与人工协作**：
   - 多数 Selene 游戏经 `IDirectInput` 轮询按键，后台 `PostMessage` 与过短按键常无响应。
   - 切界面优先前台 `SendInput` 并留足按住时长；若仍无法离开主菜单或进入剧情，请用户协助切至目标场景后再截屏核验，验毕及时关闭测试进程。
