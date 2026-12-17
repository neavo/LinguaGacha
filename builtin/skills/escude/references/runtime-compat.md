本文提供 Escude / ACPX 专属 `ESC-ARC2` 排序判定与仅重排索引协议、原生位图字库重建与色彩保真铁律、双轨原生 Win32 文本与强加壳止损，以及明文源码隔离探针协议。通用字体铁律、三阶跨代码页原则与排障通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、`ESC-ARC2` 索引排序跨代矩阵与免转区重排

不同年代 Escude 构建的二分比较器截然不同，**严禁不经实测就按固定规则重排索引**：

|构建特征|运行时比较器|原包典型序特征|简体中文（`ACP = 936` / `LCID = 2052`）策略|
|---|---|---|---|
|**早期 / 中期**<br>（常见 2014–2017）|区域相关 ANSI 忽略大小写比较（`lstrcmpiA` / `CompareStringA(LOCALE_USER_DEFAULT, ...)`）|下划线 `_` 排在数字 `0–9` 之前（如 `adv_bind_b3` < `adv_bind00`），或含日文文件名|先核验**全部 `.bin`**（含 `gfx.bin`/`snd.bin`/`map.bin`）在 LCID 2052 下的二分命中；失配时按目标 LCID **仅重排 12B 加密索引记录**|
|**后期**<br>（常见 2020–2026）|区域无关 ASCII 小写 ordinal 字节序（`compareAsciiIgnoreCase`）|数字 `0–9` 排在下划线 `_` 之前（如 `bg_efect2` < `bg_efect_`），多为纯 ASCII|**严格保持原索引顺序**，切勿按 Windows LCID 重排|

仅重排索引 4 条铁律：

1. **先实证再动手**：由 `_` 与 `0–9` 相对序初判，有明文源码时用下方 `pack_open()` 探针实机确认比较器。
2. **严禁转 Unicode 排序**：须把**原始 CP932 文件名字节**直接传入 Win32 `CompareStringA(2052, 1 /* NORM_IGNORECASE */, raw_a, -1, raw_b, -1) - 2`（经 `@lg/uv` 调用 `ctypes.windll.kernel32.CompareStringA` 算出 `indexOrder`），严禁解码为 Unicode 后按拼音/笔画排序。
3. **只排索引不动载荷**：将 `indexOrder` 传入 `writeEscArc2(orig, replacements, { indexOrder })`，文件名表与音视频物理载荷逐字节不动。
4. **冲突即止损**：若不同文件名在目标 LCID 比较返回 `0`，立即停止并如实报告，严禁擅改资源路径。

# 二、原生位图字库重建与色彩模式铁律

不同作品的字库路径、格位与色彩模式差异显著，一律以目标作品 `gfx.bin` 实测与 `misc/text.c` 为准：

|典型形态|路径示例|常见页尺寸与格位|色彩模式特点|
|---|---|---|---|
|单套灰度 BMP|`font\00\00..95.bmp`|352×132（16×6 格，22×22 px）|8-bit 灰度 `L`；可核查 `global.h` 能否将 `DIR_FONT` 重定向到小主包免重打 `gfx.bin`|
|单套调色板 PNG|`font\00\00..95.png` + `sample.png`|320×120（16×6 格，20×20 px）|`00..95` 为 8-bit 线性灰阶调色板 `P`，`sample.png` 为 `RGB`；`94` 页 ASCII 仅占左半格|
|多字号双字重 PNG|`font\{12..32,112..132\}\{00..95,sample}.png`|`16*s × 6*s`（常规/粗体成对）|**混用模式**：`00..93` 与 `95` 常为 `P`，`94` 为 `L`，`sample` 为 `RGB`|
|新版分语言 PNG|`font\ja_jp\%02d\%03d.png` + `font\ascii\%02d\{ms,pp}.png`|`16*s × 6*fh`，`fh = s + (s + 5) // 6`|多为 `L`；ASCII 拆为等宽 `ms.png` 与比例 `pp.png`|

重绘与生效 5 条硬约束：

1. **逐页保真原色彩模式与调色板**：读取每页原 `mode` 与 `palette`；原为 `P`（256 级线性灰阶 `PLTE`）须按原调色板写回 `P`，**严禁一刀切存为 `L`**；未改格逐像素零变动。
2. **高分母图缓存防超时**：重绘 10–20 套字号时，按 `(char, isHalf, weight)` 缓存一次高分母图（如 `128×128`）再 `LANCZOS` 缩放到各字号。
3. **统一基线与防串格**：用 `ws.fontsDirectory` 的 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf` 在共同基线绘制，断言墨迹不越格、半角右半区清零，核对 `…`/`—` 及全角标点居中。
4. **锁死 `FT_SYSTEM` 屏蔽外部 `Face`**：有明文源码时排查 `misc/text.c` 中 `init_default_font()` 读取 `ini_gets("Font", "Face", ...)` 切 `FT_USER` 的分支并置空屏蔽（如 `user_font_name[0] = 0;`），防旧配置绕过位图字库渲染乱码。
5. **同步半角宽与设置样例布局**：引入半角字或换字库后，核对 `misc/text.c` 半角宽表（`ascii_w`）与 `sys/config.c` 文本样例的字符/精灵上限、画布行高及居中公式（常见坑：原版按 `20 * char_count` 算居中致含半角译文右偏，或 22px 画布裁切 24px 字体下沿）。

# 三、双轨原生 Win32 文本与强加壳 EXE 止损

免转区运行在简体中文 Windows（`ACP = 936`）时，直调 Win32 ANSI（`*A`）的文本须与游戏内 `CP932` 位图文本彻底分轨：

- **主窗口标题**：先查 `main.c`/`global.h` 确认真实来源——来自 `configure.cfg` `Title=` 时直接写 `GBK`（`< 256` 字节）；硬编码在源码 `caption(...)` 时将其排除出字库映射池，按 `GBK` 编码后把所有 `>= 0x80` 字节写成 `\xHH` 十六进制转义写入源码（躲过 C 词法器 CP932 拆字并直传 `SetWindowTextA`）。
- **未加壳 EXE 原生常量与对话框**（如 `configure.exe`、主 `.exe` 退出确认 `MessageBoxA`）：
  - `.rdata` 定长槽位按 `GBK` 原地写回并断言 `len <= limit`、尾部补 `\0`，验证 `.text` 与声明槽外零改动；
  - `.rsrc` `DLGTEMPLATEEX`（魔数 `01 00 ff ff`）按 `UTF-16LE` 原地重写，保持 4 字节对齐与总长不变并重解析校验；
  - 独立封入单独 `.generic` 包，交付注明绑定简体中文（`ACP = 936`）。
- **强加壳 EXE 止损**：主 `.exe` 含高熵无名加密节（熵 `7.9+`）时不强行脱壳或二进制硬修，未汉化原生弹窗在交付说明如实披露。

# 四、明文 C 源码隔离副本探针协议

含 `<Product>.bin` 明文 C 源码包时，在隔离副本中通过轻量插桩数秒内完成实机闭环：

1. **存档隔离与静音**：在隔离副本 `main.c` 临时将 `save_path` 重定向为 `"."` 并静音。
2. **`pack_open()` 全量索引探针**：启动初期遍历全部受影响 `.bin` 成员名调用原生 `pack_open()`，将命中数与缺失列表写入临时 `.probe` 后立即退出，一锤定音验证 `ACP = 936` 封包排序兼容。
3. **`gsave()` 真实图层截屏**：在 `sys/title.c`、`adv/adv.c`、`sys/config.c` 绘制后调用 `gsave()` 导出 PNG 经 `ws.emitImage()` 验收——**只保存彩色合成文字层**（如 `BT_ADV_TEXT_COLOR`），**严禁对独立透明度平面**（如 `BT_ADV_TEXT_ALPHA`）调 `gsave()`。
4. **退出确认窗实测**：启动真实窗口后发送 `WM_CLOSE`，枚举 `#32770` 弹窗验证标题与正文无乱码且「取消」继续、「确定」退出码 `0`。
