本文提供 Artemis Engine 跨版本统一 `UTF-8` 升级细则、字体与缓存排雷、零代理 DLL 免转区决策矩阵及实机排障协议，配合主技能 [SKILL.md](../SKILL.md) 执行。

# 旧代 `SHIFT_JIS → UTF-8` 升级与补丁卷约束

全部实证过的 Artemis 构建（`Rev.1619` `pf2` 至 `Rev.3183` x64 `pf6`/`pf8`）均具备两项原生能力：启动时按 `%s.%03d` 升序叠加同目录补丁卷（可覆盖 `system.ini` 与低号补丁卷），以及通过 `ini.Charset` 原生支持 `[WINDOWS]` 下的 `CHARSET = UTF-8`。统一升为 `UTF-8` 可原生兼容简繁中，省去脆弱的 `CP932` 码位重映射字体，但须落实以下约束：

- **`.pfs.999` 禁区**：实测中期构建（如 `Rev.2398`）加载 `.pfs.999` 会触发特殊屏蔽，导致主包内 `system.ini` 失效并回退默认 `main.iet` 报错。补丁卷编号一律取 `mergePfsVolumes()` 计算的 `nextPatchExt`（`.000`～`.998`），魔数与主包保持一致。
- **全量脚本转码与非 ASCII 路径直匹配**：
  - `system.ini` 在 `[WINDOWS]` 段显式写入 `CHARSET = UTF-8` 后，引擎按 `UTF-8` 解码全部参与加载的 `.iet`/`.lua`/`.txt`/`.csv`（含未改译文的脚本），必须全量转为无 BOM `UTF-8`；不参与脚本解析的辅助文件（如 `desktop.ini` 或仅含注释的 `CP932` 残留配置）保持原样，不因单一辅助文件触发 `UTF-8` 断言中断。
  - 引擎查 PFS 成员路径时拿脚本 `CHARSET` 原始字节直匹配归档索引，不做跨编码归一化。因此原主包存在 `CP932` 非 ASCII 路径时，须走路径 B 经 `writePfs(..., { nameEncoding: "utf-8" })` 同步重编主包索引；否则脚本转 `UTF-8` 后无法命中主包内的日文路径资源。
- **`system="length"` 字节长度耦合**：该接口返回**字节数**而非字符数（`CP932` 每汉字 2 字节，`UTF-8` 每汉字 3 字节）。升级前全局搜索 `system="length"`，若脚本据此拼接底图名（如 `win_name3`～`win_name9`）或限制玩家改名上限，须同步修正换算系数或钳位上限。
- **极少数不可切 `UTF-8` 兜底边界**：仅当经实机核验目标构建确实不支持 `CHARSET = UTF-8` 时，才降级走 `CP932` + `fonttools` `cmap` 重映射，并严守四条底线：映射池排除全包原脚本已用字符与尾字节 `0x5C`（`\`）；保存后用 `getGlyphID` 而非 glyph name 回读校验；原生标题与弹窗单独按系统代码页编码；存在 `[ime]` 玩家输入时禁止激进子集化。

# 字体渲染链、`.rft` 绕过与 `_font_cache` 清理

原附日文字体（如 `Migu2M`、`VL-Gothic`、`KleeOne`、`SourceHanCodeJP`）不仅简中缺字 27%～33%，Big5 繁中常用字也缺失 120～613 字（含「你、內、偷、傢、值、寬、嗯、啪」等高频字），**简繁中均不得直接沿用原附日文字体**。

## 绕过 `.rft` 光栅字体（防正文锁死在注音字号）

引擎 `CFontRenderer` 固定按以下顺序选择渲染后端：

1. `CFreeTypeFont`：按完整路径直接打开 `.ttf` / `.otf` 查 Unicode `cmap`；
2. `CRenderedFont`：在无扩展名路径后自动拼接 `_<size>.rft` 加载离线光栅字库；
3. `CSystemFont`：按系统已安装字体表匹配。

- **暗雷根因**：若 `msg.iet` 等脚本的正文 `face` 省略 `.ttf` 后缀（原意走 `.rft`），仅删除或改名 `.rft` 会令正文 `SelectFont` 全链失败并**静默沿用上一次成功的字体状态**——一旦剧情经过 `[ruby]`（其 `rubyface` 常带 `.ttf` 后缀），正文就会被永久锁死在极小的 `rubysize`（如 14px）。
- **正确做法**：**保留原主包内的 `.rft` 不删不改**；全量扫描 `system/*.iet` 与 `fontdefault`，把所有省略扩展名的 `face` 补全为真实 `.ttf` / `.otf` 路径，引擎第一步即命中 `CFreeTypeFont` 并按正常 `size` 渲染。

## 清理或绕开 `_font_cache/index.dat`

部分现代 `pf8` 作品启动时调用 `e:restoreFontCache(...)` 加载 `_font_cache/index.dat` 预渲染字形缓存：

- 若同包已内置全覆盖 Pan-CJK 字体（如 `font01` 为 `SourceHanSans`、`font04` 为缺字的 `SourceHanCodeJP`），**优先在 `.tbl` 中将样式重绑到全覆盖字体槽**，零增重且自然绕开旧字体缓存；
- 若必须原地替换被缓存的原字体文件，同步禁用或清空对应 `_font_cache/index.dat` 的加载，防止屏幕残留旧缓存错字。

## 单槽替换与玩家输入子集化边界

- **按实际绑定槽替换**：仅替换脚本实际引用的字体槽，不把全字库字体盲目覆写到未使用的备用槽位，避免包体无谓膨胀。
- **存在动态输入时禁激进子集化**：脚本含 `[ime`、`textfield` 等玩家自由改名功能时，**禁止仅按剧情已用字符做激进子集化**（会导致玩家输入汉字变白块并破坏 `system="find"` 重名检测），应保留完整字体或至少保留 GB2312/Big5 全量常用字集；`UTF-8` 模式下玩家输入与脚本禁用表天然同码。

# 零代理 DLL 免转区决策矩阵

Artemis 的文本解码（内置 `babel`）、字体渲染（`CFreeTypeFont`）与包内查表均不依赖 Windows 区域设置。开工前检查主程序 PE 架构（x86 / x64）与导入表（`SetWindowTextA/W`），按三档闭环，**默认不引入代理 DLL**：

|主程序代际特征|免转区启动与路径边界|窗口标题 `[caption]`|原生弹窗 `[dialog]`（`CDialog`）|
|---|---|---|---|
|**老代纯 ANSI**<br>（如 `Rev.1619` x86：导 `SetWindowTextA`、无 `SetWindowTextW`）|ASCII 主程序名在 ASCII 与 `GBK` 目录均可直启|直吃系统 `ACP`，按目标系统代码页（如 `GBK`）或纯 ASCII 写入|同样直吃系统 `ACP`，可见弹窗按目标代码页或纯 ASCII 写入|
|**中期混合 32 位**<br>（如 `Rev.2398` x86：导 `SetWindowTextW` + `RegisterClassA` + `CreateFileW`）|路径经 `CP932` 中转，禁放含非 `CP932` 简体字目录；日文 EXE 名改用 `root.pfs` 回退即可直启|免转区 + `UTF-8` 原生显示简繁 Unicode（**禁挂 LE/LR**）|已 Unicode 化，免转区 + `UTF-8` 原生显示简繁中文|
|**现代构建**<br>（`Rev.2751` 配 `root.pfs`、`Rev.3063`/`Rev.3183` x64）|原日文 EXE 名、补丁卷与含简体字中文目录均原生直启|原生显示简繁 Unicode|原生显示简繁中文|

两项关键操作要点：

- **老代纯 ANSI 混编约束**：保持其余脚本全 `UTF-8`，将 `[caption]` 字面量与游戏内共享标题变量（如 `g.gametitle`）拆开，仅对 `[caption]` 与可见 `[dialog]` 写入目标代码页字节；注意避开 `GBK` 尾字节 `0x5C`（`\`）转义风险，且对该混编文件不做整文件 `UTF-8` 严格解码断言。
- **中期 32 位构建切忌挂转区**：实测在 `Rev.2398` 上挂 LE/LR 日语转区会触发 `RegisterClassA + SetWindowTextW` 双重转码，甚至尾字节吞 `\0` 导致标题栏越界读内存乱码；免转区配合 `root.pfs`（原主程序为日文名时，保留原 EXE 名并将主包与全部分卷前缀同步命名为 `root.pfs` / `root.pfs.<NNN>`）即可干净运行。

# 独立副本实机排障与抓图协议

1. **隔离副本与原版对照**：所有启动测试在独立副本目录运行，去除下载文件携带的 `Zone.Identifier` 标记；遇报错或黑屏先同环境运行未改原版对照。
2. **规避 D3D9 后台抓图黑屏**：部分 Direct3D 9 构建在无激活后台用 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 会拍出全黑客户区。仅在测试副本补丁的 `system.ini` 中临时设置 `FORCE_SOFTWARE_RENDER = 1` 即可稳定抓清画面（正式交付务必恢复原值 `0`）。
3. **清档开新档验排版**：`savedata/autosave.dat` 与普通存档会序列化消息层的 `face`、`size`、`left`、`top`、`width`；改字体或版式后须删除测试副本 `savedata/` 开新档验证，且正式交付严禁夹带测试 `savedata/`。
4. **全画面体检**：核验截图时同步检查窗口标题栏、姓名框（含长译名底图）、正文区字号与折行、UI 按钮与确认弹窗，避免只盯单处漏看标题栏乱码。
