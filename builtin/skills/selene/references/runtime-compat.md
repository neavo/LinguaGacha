本文提供 Selene / Selene-Lue 专属编码分流、`SFF/FFS` 位图字库重绘、无 SFF 内嵌 TTF 轮廓移植、EXE `.reloc` 原地池化及 D3D9/DirectInput 实机排障细则。通用字体铁律、三阶跨代码页原则与排障通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、编码分流与默认零 DLL 原则

Selene 不同界面走不同解码路径，写回前严格按消费路径分流（默认不引入代理 DLL）：

|文本消费路径|底层解码机制|正确写回编码|常见翻车现象|
|---|---|---|---|
|离线 `SFF`/`FFS` 位图字库|按 Shift_JIS 首字节查 `Selene.dll` 内部 128 KiB 静态表（不依赖 OS `ACP`）|经 `allocateSffSlots()` 映为伪 CP932 双字节，用 `LGBaseFont` 重建 `.SFF` 与图集|直写 GBK 或未建字图导致缺字/方块|
|包内 `.TTF`/`.OTF` 动态渲染|`IsDBCSLeadByte`（走 OS `ACP`）拆字 + `GetGlyphOutlineA`（`SHIFTJIS_CHARSET` 走 CP932）查 `cmap`|表外汉字映射到 **CP932/CP936 双边合法首字节 `0xE0..0xEA`**，同步保留原壳移植 `LGBaseFont` 轮廓改 `cmap`|首字节落非双边合法区致拆字错位，或直换大度量字体触发堆崩溃|
|Win32 标题与系统弹窗|`CreateWindowExA`/`SetWindowTextA`/`MessageBoxA` 走当前系统 `ACP`|按目标系统编码写入（简体中文用 `GBK`）；极紧短槽写纯 ASCII|按 CP932 写入导致中文 Windows 标题栏乱码|
|纯资源对话框（`Dialog.dll`）|Win32 `DLGTEMPLATE` 资源表原生 `UTF-16LE`|按原码元上限原地写回 `UTF-16LE`，不足右补半角空格（总长不变）|超长写坏后续控件偏移|

# 二、路线 A：`SFF / FFS` 离线位图字库重建

## 1. 两代码表选取

`parseSff()` 与 `buildSff()` 统一处理初代 `SFF\0`（7,033 槽）与二代 `FFS\0`（9,362 槽），每条字形记录为 `{ page, ox, oy, x0, y0, x1, y1 }`：

- **二代 `FFS\0`**（Beta 1.0.5～1.0.8）：三版 `Selene.dll` 静态 LUT 逐字节一致，直接调用 `getFfsCodeTable()`。
- **初代 `SFF\0`**：`getSffV1CodeTable()` 覆盖已实证安全区 `0..3644`（含全部 2,965 JIS 一级汉字）；需用 `3645..7032` 或遇未知变体时，用 `extractLutFromSeleneDll()` 从随附 `Selene.dll` 提取核对。

## 2. 重绘与写回 4 条铁律

通过 `@lg/uv` 调用 `Pillow` 配合 `ws.fontsDirectory` 下的 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf` 栅格化字形：

1. **贴图名严禁带扩展名**：`Selene.dll` 会自动拼接 `"." + pExt`（如 `png`/`tga`），写回 `Font_00.png` 会查找不存在的 `Font_00.png.png`（`buildSff()`/`verifySff()` 自动拦截）。
2. **保护系统槽、特判空格与槽区优先级**：默认保护 `0..364` 系统槽（ASCII、数字、时间戳符号、滑块 `□`/`■`）及原光标槽（如 `223` 的 `＞`），传入 `preserveSlots`/`passthroughCodes`；全角空格 `0x8140` 由引擎硬编码特判不在 LUT 中；优先分配标准 JIS 汉字区，混排半角或 ASCII 标签时传 `passthroughAscii: true`。
3. **重排网格必须新建全透明底图**：禁止覆画在旧 TGA 上，防格缝残留旧日文碎边。
4. **描边、窄格防裁切与 TGA 格式**：校验全部字符 `getmask`/`getbbox` 非空；窄格半角字符加描边时先在留边距临时画布绘制，裁取 `getbbox()` 按目标格 `LANCZOS` 等比居中贴回防 1px 描边裁切；32bpp `TGA` 保持无压缩顶行优先（`img_type = 2`、`desc = 0x28`）且通道序与原图一致。

# 三、路线 B：无 SFF 的内嵌 TTF / OTF 动态渲染

当 `.Pack` 无 `.SFF` 但含 `.TTF`/`.OTF`，且主程序静态导入 `AddFontResourceA`/`CreateFontIndirectA`/`GetGlyphOutlineA`/`IsDBCSLeadByte` 时采用本路线（经 `@lg/uv` 调用 `fonttools`）：

1. **防范无越界检查堆崩溃（`0xc0000005`）**：部分作品按 `tmHeight`/`gmCellIncX` 分配 D3D9 纹理缓冲后直接拷贝 `GetGlyphOutlineA` 位图且不做边界裁剪，直接替换更大度量中文字体会写穿堆内存闪退。
2. **保留原字体壳移植 `LGBaseFont` 轮廓**：
   - 保留原日文字体的 `unitsPerEm`、`ascent`、`descent`、`usWinAscent`、`usWinDescent` 与 `name` 表，置位 `OS/2.ulCodePageRange1` 的 JIS 位（`1 << 17`）；
   - 子集化老日文字体前将 `gasp`（及无需保留的 `GSUB`/`mort`/`vhea`/`vmtx`）加入丢弃列表，防尾部冗余触发 `fonttools` 崩溃；
   - 从 `ws.fontsDirectory/LGBaseFont-Regular.ttf`（或 `Bold`）用 `DecomposingRecordingPen` 分解提取轮廓缩放平移入原字体壳，保留原 ASCII 与标点；
   - **强断言全部注入字形满足 `0 <= xMin <= xMax <= unitsPerEm` 且 `descent <= yMin <= yMax <= ascent`**，更新 `hmtx` 并将原码位与双边安全替身码位（首字节 `0xE0..0xEA`，尾字节避 `0x5C`/`0x7F`）写入 `cmap`。

# 四、EXE 硬编码文本与 PE `.reloc` 原地池化

- **全部不超原槽**：直接原地写回并以 `\0` 补齐，保持文件大小与无关字节零变化。
- **部分超原槽、总长小于原池且 EXE 含完整 `.reloc` 表**：优先做**原地池化 Best-Fit 重定位**（不扩 PE 节区、保持原字节长度）：
  1. 用 `pefile` 解析重定位表，**仅以 `IMAGE_REL_BASED_HIGHLOW`（`type === 3`）为权威引用集**建 `VA -> [file_offsets]` 反查表，严禁全文件裸搜 VA 字节；
  2. 确认所有待迁移条目均命中 `.reloc` 且无串内偏移指针；固定不迁条目（如原地 GBK 标题），清空其余原串区并合并间隔 `<= 4` 字节的全零填充区组成连续 `arena`；
  3. 按长度降序 Best-Fit 放入 `arena` 并统一更新引用 `VA`；
  4. **无污染回溯校验**：将新串与已改引用还原为原值，断言除合法复用的对齐零字节外全文件逐字节一致。

# 五、D3D9 / DirectInput 专属实机排障

遵循 `generic-package` `references/win32-compat.md` 排障通则，并补充 Selene 专属排障约束：

1. **优先查 `Log.html`**：遇闪退、黑屏或字库未生效时先读运行期生成的 `Log.html`（`CP932` 编码，含 Direct3D 错误与 `CFileManager::Load` 记录），交付严禁夹带测试 `Log.html`。
2. **D3D9 抓图防黑白屏**：Selene 的 D3D9 窗口常无 UIA 控件树且 `PrintWindow` 易拍全黑/全白；确认前台可用时短暂置顶按窗口 `bounds` 裁剪核验，出现遮挡绝不可当作通过。
3. **DirectInput 输入**：多数 Selene 经 `IDirectInput` 轮询按键，后台 `PostMessage` 常无响应；优先前台 `SendInput` 并留足按住时长，必要时请用户协助切场景后截屏核验。
