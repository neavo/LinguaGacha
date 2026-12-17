本文提供 RPG Developer Bakin（`1.x` 与 `2.x`）原生 `.rbr` 程序集追踪、条件依赖审计、跨代字体校准与超框治理、原生菜单宿主识别及隔离副本实机排障细则，配合主技能 [SKILL.md](../SKILL.md) 执行。

# 读取、追踪与修改 `.rbr`

## 准备游戏程序集与目录上下文

1. 在 `work/` 的独立子目录中准备当前游戏的 `common.dll` 及实际依赖（如 `YamlDotNet.dll`、`SharpKmyCore.dll`、`SBControl.dll` 等）。遇到 `0x80131515` 时核查 Windows 下载来源标记和程序集加载路径。
2. 用匹配游戏运行环境的 .NET Framework `csc.exe` 编译 C# 辅助程序。`Script.name` 与 `Name`、`Cast.usePictBook` 与 `UsePictBook` 等成员仅大小写不同，PowerShell 直接访问可能抛出 `ExtendedTypeSystemException`。
3. 从首条版本记录读取 `romVersion`，按当前程序集构造函数创建 `Yukar.Common.Catalog`。调用任何记录的 `load()` 前，通过反射设置静态字段 `sInstance`、`sLoadRomVersion` 与 `sRomVersion`（后两者填入读出的版本）；版本不匹配可能触发 `Wrong line` 或 `ArgumentOutOfRangeException`。
4. 先加载 `GameSettings.rbr` 并写回 `Catalog.gameSettings`，再加载依赖它的数据库、事件与布局记录。反射遍历对象时跳过 `gs`、`Parent`、`Owner` 等回环引用，避免把多维数组当作单维列表访问。

## 用 `BinaryReader` 追踪记录内偏移

每条记录用 `new TraceReader(new MemoryStream(payload))` 调用原生 `load()`，在 `Hits` 中取得字符串 .NET 长度前缀起点和原文（空串一并保留）。重名字段或相同文本出现在多个参数槽时，在 `ReadString()` 内结合 `System.Diagnostics.StackTrace`、对象字段、事件指令与参数序号消歧；引擎另建子流时须单独追踪并换算回原负载坐标。

```csharp
using System;
using System.Collections.Generic;
using System.IO;

// 每个读取器只追踪一条记录，偏移从该记录的负载起点计算。
sealed class TraceReader : BinaryReader {
    public readonly List<Tuple<long, string>> Hits = new List<Tuple<long, string>>();
    public TraceReader(Stream payload) : base(payload) {}

    public override string ReadString() {
        long offset = BaseStream.Position; // 读完字符串后流位置已指向下一字段。
        string text = base.ReadString();
        Hits.Add(Tuple.Create(offset, text));
        return text;
    }
}
```

## 审计事件、脚本与 C# 条件依赖

按主技能「名称与变量条件审计原则」，通过反射对 `GameSettings.rbr` 及全部 `map/*.rbr` 并结合包内 C# 脚本执行只读全量扫描：

- **`0x700`（`Yukar.Common.Rom.Event`）**：遍历 `sheetList` 内每页的 `condList`，筛查 `Condition.type` 为 `COND_TYPE_STRVARIABLE`（`12`）或 `COND_TYPE_ARRAY_STRVAR`（`13`）的条目，记录变量名、比较方式与比较值。
- **`0x710`（`Yukar.Common.Rom.Script`）**：遍历 `commands`，筛查 `FuncType` 为 `IF_STRING_VARIABLE`、`STRING_VARIABLE`、`CHANGE_STRING_VARIABLE`、`REPLACE_STRING_VARIABLE` 及 `CALL_CS` / `CALL_CS2` / `CALL_BATTLE_CS` 的参数。
- **自定义 C# 脚本（`script/*.cs`、`battlescript/*.cs`）**：扫描名称比对（`==`、`case`、`StartsWith`、字典键）及 `SetVariable` 写入源，确认变量是否仅作内部条件键。
- **二进制改写边界**：纯内部判断键优先在唯一写入脚本保持或反向还原原名；确需同步改写 `0x700` 条件值时，用 `TraceReader` 定位事件页子块 `u32` 长度头与字符串偏移，纳入统一同步表经 `patch_rbr_strings(..., subchunk_len_offsets=...)` 批量改写后重读校验。

## 选择安全保存方式

- `GameSettings`（`0x100`）直接 `save()` 可能丢失公共事件子文件夹；`NItem`、`NSkill`、`Condition` 的 `EffectParamSettings.saveOldData` 在脱机环境中可能因缺少上下文而失败。统一通过 `patch_rbr_strings()` 替换已定位字符串，保留未改目录原块。
- 对 `LayoutProperties`（`0x2004`），先验证零改动 `load() → save()` 与原负载逐字节一致，再修改字段。反射修改 `Vector2` 等嵌套值类型时须逐层赋回父字段；保存后重读目标字段并再做一次零改动往返，任一往返失败则保留底稿查明差异，不得丢弃未读尾部。

# 字体校准、活跃布局与超框治理

## 跨代字体生效链路

按 `common.dll` 实际成员判定引擎代际与字体来源，禁止凭猜测只替换单个字体文件：

|引擎代际|判定依据（`common.dll`）|字体文件位置|必检生效开关与元数据|
|---|---|---|---|
|Bakin `1.x`（如 `1.2`–`1.11`）|仅存在 `GameSettings.gameFont`，无 `SystemGraphics.default*Font`|内层 ZIP `font.ttf`|核查 `GameSettings.gameFont`：只要非空（如 `"HGPMinchoE"`），`GraphicsCore.setGameFont()` 会置 `useSystemFont = true` 并**跳过内嵌 `font.ttf`**；替换应用字体时须将其清空为 `""` 并回读验证|
|Bakin `2.x`（如 `2.5`–`2.7`）|存在 `SystemGraphics.defaultMessageFont` 与 `defaultLayoutFont`|尾段资源表 `res\font\*`|解析 `ResourceItem.rbr` 中全部 `0x1135`（`Yukar.Common.Resource.Font`）记录，核查 `guId`、`path`、`Size`、`DefaultScale`、`YOffset`、`LineOffset` 与 `BoldWeight`；结合 `GameSettings` 与活跃布局仅替换实际在用的字体槽位|

## 锁定真正在用的布局与字体槽

Bakin 工程的 `Layout.rbr` 常残留多套未启用的历史模板（名称类似默认对话或旧分辨率版本），排查或修改排版前必须先锁定真实目标：

1. **筛出活跃布局**：读取 `LayoutProperties.UserLayoutNodes`（及必要时的 `SystemLayoutNodes`），**只关注公开属性 `LayoutNode.UseInGame == true`** 的节点，结合 `LayoutNode.Usage` 确认对白、消息、战斗、菜单分别绑定了哪个节点，严禁凭名称猜默认模板。
2. **反查真实字体槽与引用面**：读取活跃布局下 `MenuItem.font` GUID（空 GUID 回退至 `defaultMessageFont` / `defaultLayoutFont`），映射到 `0x1135` 字体资源路径，并统计该 GUID 在全量 `Layout.rbr` 中的引用次数，避免“改了几乎无人引用的默认槽、画面纹丝不动”的假阴性。

## 字重匹配与垂直度量校准

原字体检查、校准与 `cmap` 校验统一由 Node 调用 `generic-package/scripts/font.mjs`（零外部依赖）：

- **字重匹配**：
  - 用 `readTtfMetrics()` 读取原字体 `weightClass`。
  - Bakin `1.x` 的 `mLargeFont`（`72px` 无 Mipmap）或 `2.x` 中以大字号缩小渲染的粗体布局（常见原字重 `>= 600`），误用细体（`400`）易出现锯齿与断笔；原字重 `>= 600` 时优先选用 `LGBaseFont-Bold.ttf`，低于 `600` 或用户明确指定常规体时选用 `LGBaseFont-Regular.ttf`。
  - `kmyCore.dll` 底层 FreeType 按文件魔数解析，向 `.otf` 槽位写入 `.ttf` 字节可正常加载。
- **垂直度量校准（解决行高暴涨与超框的核心入口）**：
  - 用 `readTtfMetrics()` 计算原字体与目标字体的垂直行高比 `(hheaAscent - hheaDescent + hheaLineGap) / upm`。
  - 应用内置 `LGBaseFont` 默认垂直行高比为 **`1.48 em`**（`ascent=2376, descent=-655, lineGap=0, upm=2048`），日文游戏原字体多在 **`1.00–1.27 em`**，且 Bakin `2.x` 的 `0x1135` `Font` 资源常额外叠加正数 `LineOffset`（经 `SharpKmyGfx.Font.setLeadingOffset()` 增大行距）。直接替换未经校准的字体会导致该槽位驱动的界面与多行对白纵向明显膨胀。
  - 当目标字体垂直比例明显高于原字体时，对**真实在用的字体槽位**调用 `calibrateTtfFont(srcBuf, { ascentRatio, descentRatio, lineGap: 0, familyName: "LGBaseFontBK" })`，将总比例压回接近原字体区间（例如 `ascentRatio: 0.86`、`descentRatio: 0.21`，总 `1.07 em`，兼顾汉字主体与拉丁下伸部防剃头/剃脚），再以**同一组参数**调用 `verifyCalibratedTtf(fontBuf, { ..., requiredChars })` 核对全表与整文件校验和、三组度量与全量译文 `cmap` 0 缺字。
  - 若原字体本身行高比已接近 `LGBaseFont` 而无需校准，复用 `verifyCalibratedTtf()` 校验未校准 `LGBaseFont` 时须显式传入实测 `{ familyName: null, ascent: m.hheaAscent, descent: -m.hheaDescent, lineGap: m.hheaLineGap, requiredChars }`，避免触发默认校准值断言。

## 超框三层处理阶梯

遇到多行对白或 UI 文字裁切时，严格按以下顺序排查，**优先全局源头治理，避免单框硬编码补丁**：

|层级|动作|适用条件与注意事项|
|---|---|---|
|**1. 全局源头（首选）**|用 `font.mjs` 校准**真实在用字体槽位**的垂直度量|换字导致行高比明显膨胀时使用；一处校准即可全局修复该字体驱动的所有对白、消息与菜单栏，0 改动 `Layout.rbr` 坐标且不增加立绘遮挡|
|**2. 局部容器（按需）**|修改 `UseInGame == true` 的目标 `LayoutNode` 内 `MenuItem` 容器|仅当全局行高已与原版一致、但个别容器天生过矮/过窄时使用；对话框扩高应固定底边向上延展（`pos.Y -= Δ`、`size.Y += Δ`），同步补偿相对底边的翻页光标等子项并核对文字区高度；仅在不宜扩框的窄按钮或状态栏微调 `scale` / `textScale`|
|**3. 横向超宽（定向）**|局部精简极少数超长单行译文|仅当单行字符过长触发 `MessageReader.wordWrap` 额外折行导致总行数增加时使用；禁止为了行高问题全局破坏原稿硬换行结构|

# 原生菜单宿主

跨代活跃菜单宿主分布如下（`kmyCore.dll` 在 `1.11+` 仍常残存死资源，不可误改）：

|引擎代际|活跃菜单宿主|
|---|---|
|`1.2` / `1.7`|`kmyCore.dll`|
|`1.11`|`kmyDX12.dll` 与 `kmyOGL.dll`|
|`2.5` / `2.7`|`kmyWindowsCommon.dll`|

`pe_menu.is_menu_host(path)` 要求 DLL 含 `RT_MENU` 且同时从 `USER32.dll` 导入加载函数（`LoadMenuA` 或 `LoadMenuW`）与挂载函数 `SetMenu`（仅有 `SetMenuItemInfoA` 不构成宿主证据）。对照实际画面确认菜单生效；画面有菜单却未命中时追踪播放器实际加载模块，未查明前保留原件并说明缺口。

# 运行时验证与实机排障协议

## 用 `SharpKmyIO.FSEx` 核对主包

使用同版游戏的 `common.dll` 与 `SharpKmyCore.dll`，先确认原包可读，再在独立进程中用相同设置验证成品，避免复用原包索引缓存：

1. 按播放器启动逻辑调用 `SharpKmyBase.StdResourceServer.SetDataVersion(dataVersion)`，再调用 `SharpKmyIO.FSEx.initializeResourceFileInfo(rbpackPath)`（`dataVersion` 须从当前游戏启动器/播放器实际参数核实，不要跨版本照搬）。
2. 抽取至少一张未改贴图与全部替换过的尾段字体，调用 `existsResourceFile` 与 `readResourceFileAllBytes` 逐字节比对；Bakin `1.x` 字体在 ZIP 内，改用 `RbPack.read_member("font.ttf")` 回读。
3. 仅成品失败时，优先检查 ZIP 长度变化后尾段资源路径是否按新绝对偏移重新编码。

## 隔离副本执行与排障细则

按主技能「运行时兼容门禁与隔离副本实机核验」的四类门禁验收，执行时注意以下 Bakin 专属细节：

- **日志原版对照**：部分原版工程在 `FS::initialize()` **之前**即存在未打包模板的 `badpath texture` 报错；判定新增异常时以 `FS::initialize()` 之后并与原版日志对照为准。
- **Windows 自动推进与截帧**：向 Bakin 窗口发送 `PostMessage` 往往无法推进标题菜单与剧情对白；自动化实机核验应前台激活目标窗口后发送真实按键事件（如 `keybd_event`），连续截帧拼图后经 `ws.emitImage()` 目检。
- **旧档隔离与交付清洁**：验证旧档兼容时仅复制旧档副本到隔离目录测试，绝不触碰用户原存档；测试日志、截图与测试存档留在工作区，不放入交付目录。
