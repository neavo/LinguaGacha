本文提供 Artemis Engine 跨版本统一 `UTF-8` 升级细则、`.rft` 光栅字体与 `_font_cache` 排雷、零代理 DLL 免转区决策矩阵及专属抓图排障要点。通用字体铁律、三阶跨代码页原则与排障通则见 `generic-package` 的 `references/win32-compat.md`。

# 一、旧代 `SHIFT_JIS → UTF-8` 升级与补丁卷约束

全部实证过的 Artemis 构建（`Rev.1619` `pf2` 至 `Rev.3183` x64 `pf6`/`pf8`）均原生支持 `%s.%03d` 补丁卷叠加与 `[WINDOWS]` 下的 `CHARSET = UTF-8`。统一升为 `UTF-8` 是全局最优路线，但须落实 4 项约束：

- **`.pfs.999` 禁区**：实测中期构建（如 `Rev.2398`）加载 `.pfs.999` 会触发特殊屏蔽导致 `system.ini` 失效。补丁卷编号一律取 `mergePfsVolumes()` 计算的 `nextPatchExt`（`.000`～`.998`），魔数与主包一致。
- **全量脚本转码与非 ASCII 路径直匹配**：
  - `system.ini` 写入 `CHARSET = UTF-8` 后，引擎按 `UTF-8` 解码全部参与加载的 `.iet`/`.lua`/`.txt`/`.csv`（含未改译文者），须全量转为无 BOM `UTF-8`；不参与脚本解析的残留辅助文件（如 `desktop.ini`）保持原样。
  - 引擎查 PFS 成员路径拿脚本 `CHARSET` 原始字节直匹配归档索引，原主包含 `CP932` 非 ASCII 路径时必须走路径 B 经 `writePfs(..., { nameEncoding: "utf-8" })` 同步重编主包索引。
- **`system="length"` 字节长度耦合**：该接口返回**字节数**而非字符数（`CP932` 汉字 2B，`UTF-8` 汉字 3B）。升级前全局搜 `system="length"`，若脚本据此拼接底图名（如 `win_name3`～`win_name9`）或限制改名上限，同步修正换算系数或钳位上限。
- **极少数不可切 `UTF-8` 止损边界**：仅当实机核验目标构建确实不支持 `CHARSET = UTF-8` 时停止升级并向用户披露局限（降级走 `CP932` + 定制字体会面临编码容量、原生控件与自由输入受限）。

# 二、字体渲染链、`.rft` 绕过与 `_font_cache` 清理

原附日文字体简繁中均存在大量缺字，**不得沿用**；同包已有全覆盖 Pan-CJK 字体优先重绑，否则仅替换实际绑定字体槽为 `ws.fontsDirectory/LGBaseFont-Regular.ttf`（含 `[ime]`/`textfield` 动态输入时禁激进子集化，否则会导致玩家输入汉字变白块并破坏 `system="find"` 重名检测）。

## 1. 绕过 `.rft` 光栅字体（防正文锁死在注音字号）

`CFontRenderer` 固定按 `1. CFreeTypeFont（完整 .ttf/.otf） → 2. CRenderedFont（无扩展名拼 _<size>.rft） → 3. CSystemFont` 顺序选择渲染后端：

- **暗雷根因**：正文 `face` 省略 `.ttf` 后缀时，仅删改 `.rft` 会令正文 `SelectFont` 全链失败并静默沿用上一次成功的字体状态——一旦剧情经过带 `.ttf` 后缀的 `[ruby]`，正文会被永久锁死在极小的 `rubysize`（如 14px）。
- **正确做法**：**保留原主包内的 `.rft` 不删不改**；全量扫描 `system/*.iet` 与 `fontdefault`，把所有省略扩展名的 `face` 补全为真实 `.ttf`/`.otf` 路径，第一步即命中 `CFreeTypeFont`。

## 2. 清理或绕开 `_font_cache/index.dat`

部分现代 `pf8` 启动时调用 `e:restoreFontCache(...)` 加载预渲染字形缓存：同包已有全覆盖 Pan-CJK 字体时优先在 `.tbl` 中重绑槽位自然绕开缓存；若原地替换了被缓存字体文件，同步禁用或清空对应 `_font_cache/index.dat` 加载防屏幕残留错字。

# 三、零代理 DLL 免转区决策矩阵

Artemis 的文本解码（内置 `babel`）、字体渲染（`CFreeTypeFont`）与包内查表均不依赖 Windows 区域设置。开工前检查主程序 PE 架构与导入表（`SetWindowTextA/W`），按三档闭环，**默认不引入代理 DLL**：

|主程序代际特征|免转区启动与路径边界|窗口标题 `[caption]`|原生弹窗 `[dialog]`|
|---|---|---|---|
|**老代纯 ANSI**<br>（如 `Rev.1619` x86：仅导 `SetWindowTextA`）|ASCII 主程序名在 ASCII 与 `GBK` 目录均可直启|直吃系统 `ACP`，按目标代码页（如 `GBK`）或纯 ASCII 写入|同左，按目标代码页或纯 ASCII 写入|
|**中期混合 32 位**<br>（如 `Rev.2398` x86：导 `SetWindowTextW` + `RegisterClassA` + `CreateFileW`）|路径经 `CP932` 中转，禁放含表外简体字目录；日文 EXE 名改用 `root.pfs` 回退直启|免转区 + `UTF-8` 原生显示简繁 Unicode（**禁挂 LE/LR**）|免转区 + `UTF-8` 原生显示简繁中文|
|**现代构建**<br>（`Rev.2751` 配 `root.pfs`、`Rev.3063`/`Rev.3183` x64）|原日文 EXE 名、补丁卷与含简体字目录均原生直启|原生显示简繁 Unicode|原生显示简繁中文|

两项操作要点：

- **老代纯 ANSI 混编约束**：其余脚本全 `UTF-8`，将 `[caption]` 字面量与游戏内共享标题变量（如 `g.gametitle`）拆开，仅对 `[caption]` 与可见 `[dialog]` 写目标代码页字节并避开 `GBK` 尾字节 `0x5C`（对该混编文件不做整文件严格 `UTF-8` 断言）。
- **中期 32 位切忌挂转区**：实测 `Rev.2398` 挂 LE/LR 会触发 `RegisterClassA + SetWindowTextW` 双重转码甚至越界读内存乱码；免转区配合 `root.pfs`（保留原日文 EXE 名，主包与全部分卷前缀改 `root.pfs` / `root.pfs.<NNN>`）即可干净运行。

# 四、Artemis 专属实机排障要点

遵循 `generic-package` `references/win32-compat.md` 排障通则，并留意两项专属操作：

- **规避 D3D9 后台抓图黑屏**：部分 Direct3D 9 构建后台 `PrintWindow` 会拍出全黑客户区，仅在测试副本补丁的 `system.ini` 临时设 `FORCE_SOFTWARE_RENDER = 1` 即可稳定抓清画面（正式交付务必恢复 `0`）。
- **清档开新档验排版**：`savedata/autosave.dat` 与普通存档会序列化消息层 `face`/`size`/`left`/`top`/`width`，改字体或版式后须删除测试副本 `savedata/` 开新档验证。
