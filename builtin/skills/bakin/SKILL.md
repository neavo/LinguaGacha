---
name: bakin
description: 翻译、审校、分析、修改 RPG Developer Bakin 游戏前必须加载
---

内置解析器不识别 RPG Developer Bakin 游戏，游戏本体文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 Bakin `1.x` 与 `2.x`，以原生容器无损重建、三层条件审计与基于 `font.mjs` 的字体垂直度量校准为主线。

读取游戏程序集、追踪 `.rbr` 偏移、审计 `0x700`/`0x710` 条件依赖、校准字体与治理超框，以及执行隔离副本实机排障前，先读 [runtime-compat.md](references/runtime-compat.md) 对应章节。

# 来源调查

## 载体定型与防误判

盘点游戏根目录与 `data/`，结合魔数与真实结构定型，**禁止凭扩展名或目录外观盲判载体形态**。下表用到的 [rbpack.py](scripts/rbpack.py) 与 [pe_menu.py](scripts/pe_menu.py) 可按需经 `ws.skillPath("bakin", ...)` 复制到 `work/` 后通过 `@lg/uv` 的 `uv.python()` 执行：

|材料形态|识别依据与常见位置|处理原则|
|---|---|---|
|主数据容器|`data/data.rbpack`|用 `rbpack.py` 的 `is_rbpack(path)` 探测包头，再用 `RbPack(path)` 读取内层 ZIP 与尾段资源索引；疑似主包解析失败时单独调查|
|同名非容器包|如 `data/BakinBGS.rbpack`|核实为 `RIFF WAVE` 等非容器后原样保留，不能只凭 `is_rbpack(path)` 返回 `False` 排除|
|启动器覆盖包|`data/bakinplayer.pak`（ZIP 格式）|启动器可能用包内成员覆盖同名散装文件；存在时列出全部成员，记录与本次改动重合的路径|
|原生顶部菜单|`data/kmy*.dll` 的 PE `RT_MENU` 资源|用 `pe_menu.py` 的 `is_menu_host(path)` 筛选活跃宿主；用 `read_pe_menus(path)` 查清实际存在的英文（`9`）与日文（`1041`）槽位并同步处理|
|字体资源|Bakin `1.x` 在内层 ZIP `font.ttf`；`2.x` 在尾段资源表 `res\font\*`|按 [runtime-compat.md](references/runtime-compat.md) 核查生效开关、活跃布局引用与原字体度量，禁止只换文件不查引用与垂直比例|
|外置说明与数据|根目录玩家说明 `.txt`、`data/` 下自定义 C# 插件消费的 `.tsv`/`.json`|玩家说明 `.txt` 核验编码后按内置文本独立导入；自定义外置表须结合消费 `.cs` 确认查找键与显示列后按 `generic-package` 封装|
|不提取项|`revision.txt`、插件开发 `README_*.txt`、ZIP 内 `backup*` 备份 `.rbr`、贴图与音视频|记录依据后直接排除，不纳入工程|

## 文本来源与内部身份边界

底层字符串扫描会同时命中资源路径、内部键、条件常量与编辑器说明，必须按消费位置筛选：

|来源类别|典型载体与字段|提取与排除原则|
|---|---|---|
|事件对白与演出|`Script`（`0x710`）中的 `MESSAGE`、`DIALOGUE`、`CHOICES`、`TELOP`、`SPTEXT`|提取面向玩家的正文与选项；排除 `COMMENT`、`LABEL`/`JUMP`、立绘/动作/音效名及 `DIALOGUE` 的非文本参数槽|
|数据库与系统词|`GameSettings`、`Cast`、`NItem`、`NSkill`、`Condition`、`Attribute`、`Job`、`BattleCommand`、各 `map_*.rbr` 地图首名|提取显示名称、说明、战斗提示与系统词汇；排除 `map_*.rbr` 内事件 `.name`、测试/废案节点、`Camera`/`RenderSettings`/`ResourceItem` 编辑器内部名与变量定义表|
|界面布局|`Layout.rbr`（`LayoutProperties`，`0x2004`）的 `.text` 字段|排除节点名称（`Name`/`USName`、`name`/`usName`）与系统模板自带的编辑器说明|
|三处标题与启动文案|`GameSettings.name`（窗口标题）、`GameSettings.meta.title`（游戏内标题）、`GameSettings.exportSettings.windows.startupText`（加载文案）|三处独立核对，并查明包头 `loading_text` 是否另存启动文案|
|包内自定义脚本|ZIP 内 `script/*.cs`、`battlescript/*.cs`|确认未注释的玩家可见字面量（同时扫描普通字面量与 `\uXXXX` 转义串）；跳过注释死代码、调试日志与内部键|

### 名称与变量条件审计原则

凡翻译了地图名、角色名、敌人名、道具/技能/状态名等数据库显示名，或触及字符串变量赋值，**提取前必须按 [runtime-compat.md](references/runtime-compat.md) 完成三层全量只读审计**：① `0x700` 事件页触发条件；② `0x710` 脚本字符串指令与 C# 调用参数；③ `script/*.cs` / `battlescript/*.cs` 中的名称比对与变量写入源。

按消费用途选择最小副作用策略：

|消费形态|处理策略|
|---|---|
|纯内部判断键（全包核实不用于对白或 UI 展示）|**优先在唯一写入端保持原值或反向映射回原名**；不改 `0x700`/`0x710` 条件二进制，天然兼容旧存档|
|同时用于展示与条件判断，或由引擎原生写入显示名且无单一脚本入口|保留变量名，由反射追踪统一生成同步清单，**同时覆盖 `0x700`、`0x710` 与 `.cs` 比较端**；禁止在写回脚本中硬编码单条记录号或手算局部偏移补丁|

# 导入准备

## 底层原语与自包含打包

主包读写、`.rbr` 补丁、PE 菜单写回与字体垂直度量校准一律复用以下零外部依赖模块，不引入第三方 `fonttools` 依赖。封包时通过 `ws.skillPath` 拷入包目录，仅使用同目录相对导入（`rbpack.py` 与 `pe_menu.py` 由 `@lg/uv` 在 Python 3.12+ 运行；`font.mjs` 由 Node 运行，写回时由 Node 现场校准与校验字体后再交给主包写回脚本）：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("bakin", "scripts/rbpack.py"), "work/pkg/rbpack.py");
await copyFile(ws.skillPath("bakin", "scripts/pe_menu.py"), "work/pkg/pe_menu.py");
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
```

|模块|导出接口|用途与硬约束|
|---|---|---|
|`./rbpack.py`|`is_rbpack`、`RbPack`、`verify_rbpack`、`RbrRecord`、`read_rbr`、`write_rbr`、`encode_dotnet_string`、`patch_rbr_strings`|主包头探测、内层 ZIP 与尾段资源读写、`.rbr` 记录拆分/合并及按原始偏移批量改写字符串与子块长度头|
|`./pe_menu.py`|`is_menu_host`、`read_pe_menus`、`write_pe_menus`、`verify_pe_menus`|筛选实际调用 `LoadMenu*`/`SetMenu` 的菜单宿主，按原槽位写回并校验菜单树、命令与槽位外字节|
|`./font.mjs`|`readTtfMetrics`、`calibrateTtfFont`、`verifyCalibratedTtf`|零依赖读取原字体 `weightClass` 与垂直比例，从只读 `ws.fontsDirectory` 现场生成垂直度量校准副本并核对校验和与 `cmap` 0 缺字|

## 分包与底稿冻结

|载体|分包与私有定位|底稿与依赖边界|
|---|---|---|
|`data.rbpack`|同一主包的 `.rbr` 记录、`.cs` 脚本、同步清单与字体策略合入单个 `.generic`；只替换 `members` 与 `resources` 中已有路径|数十至数百 MB 主包是冻结底稿例外：包内仅记录原包 SHA-256 与相对路径，原游戏目录记入工程知识「本地路径」；**绝不将共享字体装入 `.generic`**，导出时从 `ws.fontsDirectory` 现场读取与校准|
|菜单 DLL|每个活跃宿主单独成包，按 `(menu.res_id, menu.lang_id, item.index)` 定位并保存原文、层级与命令 ID|直接冻结原 DLL 底稿|
|外置自定义表|逐文件封包，保留底稿、行键与显示列；按原游戏相对路径组织 `file_path`|直接冻结原文件底稿|

- **自包含声明**：包内保留 `items.json`、定位说明、写回程序及所用原语模块；依赖游戏程序集与 C# 编译时，一并保留辅助源码、构建命令、所需程序集版本及所选源字体文件名与校准参数。
- **修订已有通用包**：先核对包内定位说明、底稿、记录编号基准与写回入口，不直接套用新模块编号或假设；任何写回程序、字体策略或布局改动须重新封包并按 `project-operation` 经 `files.replaces` 固化，替换后按私有定位复核 `contested` 与同文异译项，禁止按旧行号或相同原文整批覆盖。

# 原稿与条目

- **语序与说话人分离**：对白与选项按原顺序提取，禁止全文去重打散语境。`\NPL[说话人]` 与 `\NPR[说话人]`（可能位于句首，或带前导 `\r\n` 位于句末）剥离至 `name` 字段并在私有定位中记录方向与前后位置，写回时原样还原。
- **控制符与变量保护**：结合消费逻辑配置 `text-preserve`，严禁把含可译参数的标签整段保护导致漏译，也严禁误译查找键：

|语法形态|语义|处理规则|
|---|---|---|
|`\$[key]`、`\$L[key]`、`\#[key]`|命名变量 / 查找键引用|即使方括号内含源语言文字也是查找键，**整段保持原样**；画面数值变空白时优先排查此处|
|`\H[...]`、`\z[...]`、`\w[...]`、`\lipspd[...]`、`\c[...]`、`\^`、`\n`|角色引用、字号、停顿、配色与字面换行|整段保留；`\z[50]` 等小字号紧跟假名常为注音或副标题，切分时保留上下文防译成重复正文|
|`\current*`、`\select*`、`\innpriceG`、`{0}`、`{1}`|布局动态宏与格式化占位符|原样保留名称、顺序与索引|
|`\NPL[名]`、`\NPR[名]`|左右说话人框|剥离外框，仅把说话人名称放入 `name` 字段翻译|
|`\r[正文,注音]`|双段注音标签|保留 `\r[...,...]` 外壳与逗号分隔，按语境同步处理正文与注音|

- **自定义 `.cs` 脚本**：写回采用 `\uXXXX` 转义或原样 UTF-8 均须与原脚本语法兼容，并断言目标字面量出现位置唯一。

# 翻译后检查

译文写入后，对**全部待写回条目（显式含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|控制符、变量键与换行|核对保护标签、变量键、布局宏与 `{0}` 数量顺序 100% 一致；核查硬换行数与原文一致、字面 `\n` 未被误转为真实换行|补回缺失或错位标记，修复误译变量键与异常换行|
|启动文案与菜单槽位上限|校验 `loading_text` UTF-8 字节数 `<= 255`；校验每份 `RT_MENU` 保留 `(&X)`、`&&` 与 `\t` 快捷键且 UTF-16LE 总长不超原槽位|精简超长译文，严禁越界截断|
|字体全量 `cmap` 与度量门禁|对全部最终译文与姓名字符调用 `verifyCalibratedTtf(fontBuf, { ...校准参数, requiredChars })`（同时自动拦截孤立变体选择符如 `U+FE0E`；未校准字体参数写法见 [runtime-compat.md](references/runtime-compat.md)）|存在缺字时更换完整覆盖目标语言的字体，**不得扭曲译文迁就缺字**；清理无意义孤立变体选择符|
|说话人、条件同步与外置表|核对全工程说话人、数据库名一致；核对内部变量映射或 `0x700`/`0x710`/`.cs` 同步清单完整；核对外置表无非法 `\t`/`\r`/`\n` 且查找键未改|统一分歧译名，补齐断链条件，修复列结构破坏项|

# 写回与验证

## 1. 独立重建与只读门禁

封包前完成原文零改动逐字节往返与真实译文往返；正式交付脱离既有 `work/`，在空白子目录仅凭 `.generic` 材料、`writeback.input_path`、本机原包与 `ws.fontsDirectory` 独立重建：

1. **校验底稿与读取写回输入**：使用外部主包底稿时先核对 SHA-256（原位置哈希不匹配时，仅从经哈希核实一致的原始备份只读提取或按本机来源核验，不覆盖用户原目录）；读取 `writeback.input_path` 下对应 `<file_path>/items.json`，按私有定位还原姓名框、控制符、换行与条件同步改动。
2. **改写原生 `.rbr` 记录**：
   - 用 `read_rbr(data)` 读取含首条版本记录的完整序列，按成员路径、记录序号、`kind` 与原始偏移定位。
   - 对同一条记录，将全部 `(偏移, 原文, 译文)` 一次传入 `patch_rbr_strings(payload, edits, subchunk_len_offsets=...)`（全部偏移从原始负载起算，子块传入包围改动的各层 `u32` 长度头，如改 `GameSettings.meta.title` 时须含 `meta` 长度头），再用 `RbrRecord(kind, 新负载)` 与 `write_rbr(records)` 重建。仅对通过零改动逐字节往返的 `Layout.rbr` 使用原生反射保存。
   - 修改启动文案时同步更新 `GameSettings.exportSettings.windows.startupText` 与已确认存在的包头 `loading_text`；包头布局不明时保留原字节并单列缺口。
3. **落盘只读门禁**：写回与校验传入同一份预期改动，直接读取落盘成品并回读已改 `.rbr` 记录、`Layout.rbr` 字段、`.cs` 字面量与外置表：

|载体|写回|落盘只读门禁|
|---|---|---|
|主包|`RbPack(orig).write(out, **changes)`（`members`/`resources` 仅传改动项，`loading_text` 省略保留原文、传 `""` 清空）|`verify_rbpack(out, orig, **changes)` 核对包头、ZIP CRC、尾段路径按新绝对偏移重编与文件末尾、替换内容、字体文件头及未声明项；并重解析落盘 `.rbr` 核对变长字段后的记录与嵌套长度|
|校准字体|Node 调用 `calibrateTtfFont(srcBuf, options)` 按真实在用槽位现场生成|`verifyCalibratedTtf(fontBuf, { ...options, requiredChars })` 核对全表与整文件校验和、三组垂直度量及 0 缺字|
|菜单 DLL|`Path(out).write_bytes(write_pe_menus(orig, updates))`|`verify_pe_menus(out, orig, updates)` 核对菜单树、命令、全部文字与槽位外字节|
|`bakinplayer.pak`|仅同步包内实际包含的改动文件|核对 ZIP 完整性，并逐字节比对包内成员与已验证成品|

## 2. 运行时兼容门禁与隔离副本实机核验

写回与实机核验前**必须读取 [runtime-compat.md](references/runtime-compat.md)**，落实活跃布局定位、字体校准与实机排障协议。在独立游戏副本目录（使用独立空白测试存档，保留用户原目录与旧档）收集以下 4 类实机证据：

1. **原生读包（适用时）**：用同版 `SharpKmyIO.FSEx` 核验未改贴图与替换后的尾段字体可完整读回。
2. **启动日志**：核查 `data/bakinplayer_log.txt`，确认 `kmyGfx::Font::initialize()->success`，且 `FS::initialize()` 之后无新增 `Texture is not found`、C# 编译错误（`error CS`）或 `NullReferenceException`。
3. **画面与最大行数对白截屏**：按改动核对顶部菜单、贴图完整度与小号布局文字（`scale < 0.8` 处字重自然、无严重断笔或裁切），并推进至**至少一条原稿最大行数（如三行）对白**目视检查，确认无底边裁切、无剃头/剃脚、无方框缺字、姓名框与翻页光标正常，且命中本次改动的字体槽或布局节点。
4. **切图与条件触发验证**：凡翻译了地图名、角色名、敌人名等数据库显示名，**必须推进跨过首次地图切换 / 剧情转场或关键条件触发点**（存在旧档时一并用旧档副本复测），确认无黑屏挂死或事件失灵。

实机发现问题须回包固化（`files.replaces`）后重新独立重建并复验，未通过验收的产物不得交付；环境受限无法完成原生读包或图形启动时，如实列明已通过项、受阻原因与未验证范围。

# 交付说明

交付补丁时说明安装方式、版本匹配与字体选择：

- 保留原游戏相对路径与目录层级；安装前先备份原游戏目录，再按原结构覆盖。`data.rbpack` 与原生 DLL 补丁仅适用于对应的游戏版本。
- **凡替换了游戏字体，明确写明实际采用的源字体文件名**（`LGBaseFont-Regular.ttf` 或 `LGBaseFont-Bold.ttf`）及是否做过垂直度量校准。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|存在未处理的原生菜单|说明仍为原文的菜单和对应渲染后端|
|替换或校准了字体，或调整了布局容器|提示在游戏中核对多行对白、菜单按钮与说明栏排版显示正常|
|存在未处理的贴图文字、音视频或独立外置说明文档|如实列出保持原文的图像/音视频范围及外置文档替换位置|
|受环境限制未完成全流程、旧档兼容或图形实机核验|分别说明文件回读、原生读包与实机画面的覆盖边界，提示首次启动异常时检查 `data/bakinplayer_log.txt`|
