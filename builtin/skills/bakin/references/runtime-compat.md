# 读取和修改 `.rbr`

## 准备游戏程序集

1. 在 `work/` 的独立目录中准备当前游戏的 `common.dll` 及实际依赖，如 `YamlDotNet.dll`、`SharpKmyCore.dll` 和随游戏提供的 `SBControl.dll`。遇到 `0x80131515` 时核查 Windows 下载来源标记和程序集加载路径。
2. 用匹配游戏运行环境的 .NET Framework `csc.exe` 编译 C# 辅助程序。`Script.name` 与 `Name`、`Cast.usePictBook` 与 `UsePictBook` 等成员仅大小写不同，PowerShell 直接访问可能抛出 `ExtendedTypeSystemException`。
3. 从首条版本记录读取 `romVersion`，按当前程序集的构造函数创建 `Yukar.Common.Catalog`。调用记录的 `load()` 前，设置静态字段 `sInstance`、`sLoadRomVersion` 和 `sRomVersion`，后两者均用读出的版本。非公开字段用反射访问。版本不匹配时可能出现 `Wrong line` 或 `ArgumentOutOfRangeException`。
4. 先加载 `GameSettings.rbr` 并将设置加入目录，再加载依赖它的数据库记录。遍历对象时跳过 `gs`、`Parent`、`Owner` 等回环引用，避免把多维数组当作单维列表访问。

## 用 `BinaryReader` 追踪记录内偏移

每条记录用 `new TraceReader(new MemoryStream(payload))` 调用原生 `load()`，在 `Hits` 中取得字符串长度前缀的起点和原文，空串也保留。重名字段或相同文本出现在多个参数槽时，在 `ReadString()` 内用 `System.Diagnostics.StackTrace` 核实调用位置，再结合对象字段、事件指令与参数序号定位。引擎另建子流时须单独追踪并换算回原负载坐标。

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

## 选择保存方式

- `GameSettings`（`0x100`）直接 `save()` 可能丢失公共事件子文件夹。`NItem`、`NSkill`、`Condition` 的 `EffectParamSettings.saveOldData` 在脱机环境中也可能因缺少上下文而失败。按 [主技能](../SKILL.md) 只替换已定位的字符串，保留目录原块。
- 对 `LayoutProperties`（`0x2004`），先验证 `load() → save()` 与原负载逐字节一致，再修改字段。用反射修改 `Vector2` 等嵌套值类型时，逐层赋回父字段。保存后重读目标字段，再做一次无改动往返。若任一往返失败，保留底稿并查明差异，不能丢弃未读尾部。

# 字体选择与生效验证

按 `common.dll` 实际字段判断字体来源。布局节点可单独指定字体，替换前检查共享该字体的其他节点。保留资源标识、字号和非目标参数，分别回读对白和布局的最终引用。

|引擎代际|判定依据（`common.dll`）|字体文件位置|必检生效开关与动作|
|---|---|---|---|
|Bakin `1.x`（如 `1.2`–`1.11`）|仅存在 `GameSettings.gameFont`，无 `SystemGraphics.default*Font`|内层 ZIP `font.ttf`|核查 `GameSettings.gameFont`：只要非空（如 `"HGPMinchoE"`），`GraphicsCore.setGameFont()` 会置 `useSystemFont = true` 并**彻底跳过内嵌 `font.ttf`**；替换应用字体时必须同步将其清空为 `""` 并回读验证|
|Bakin `2.x`（如 `2.5`–`2.7`）|存在 `SystemGraphics.defaultMessageFont` 与 `defaultLayoutFont`|尾段资源表 `res\font\*`|核查 `ResourceItem.rbr`（`0x1135`）、`GameSettings` 与 `Layout.rbr` 实际引用的字体资源路径；仅替换实际在用资源，避免对未引用或重复槽位盲目塞入多份完整字体导致补丁暴涨|

## 字重与垂直度量

- **为何会出现「对话清晰、UI 锯齿」**：`Yukar.Engine.GraphicsCore` 同时创建两套 FreeType 位图字体图集：
  - `mFont`（`24px`）：供 `MessageReader` 对话文本 1:1 渲染，抗锯齿平滑；
  - `mLargeFont`（`72px`，**无 Mipmap**）：供全部布局文本渲染器（`TextRenderer`、`SpecialTextRenderer`、`PageRenderer` 等）按 `MenuItem.scale * 0.3333` 缩小渲染（如 `scale = 0.6` 即缩小至 `0.20x` 的 5× 欠采样）。
- **字重匹配硬规则**：Bakin 默认字体（如 `M+SmileBoom_bold`）及常见艺术标题字体多为 **`OS/2.usWeightClass = 700` 粗体**。若误用常规细体（`400`），72px 无 Mipmap 缩小渲染会产生明显锯齿与断笔：
  - 替换前用 `fonttools` 读取原字体 `OS/2.usWeightClass`；
  - 原字重 `>= 600` 时优先选用 `ws.fontsDirectory` 下的 **`LGBaseFont-Bold.ttf`**，低于 `600` 时选用 **`LGBaseFont-Regular.ttf`**（`kmyCore.dll` 底层 FreeType 按内容魔数解析，向 `.otf` 槽位写入 `.ttf` 字节可正常加载）。
- **垂直度量核对**：对比替换前后字体的 `hhea` 垂直比例 `(ascent - descent) / unitsPerEm`。若新字体明显偏高（常见如 `1.00em → 1.48em`），在实机核验与交付说明中重点检查窄按钮、状态栏与多行说明是否偏位或裁切。

# 原生菜单宿主

- **跨代菜单宿主迁移规律**：
  - `1.2` / `1.7`：活跃宿主为 `kmyCore.dll`；
  - `1.11`：渲染后端拆分，`kmyCore.dll` 仅残存死资源，实际调用 `LoadMenuA`/`SetMenu` 的是 `kmyDX12.dll` 与 `kmyOGL.dll`；
  - `2.5` / `2.7`：统一迁至 `kmyWindowsCommon.dll`（`kmyCore.dll` 仍残存死资源）。

`pe_menu.is_menu_host(path)` 要求 DLL 含 `RT_MENU`，且从 `USER32.dll` 同时导入加载函数（`LoadMenuA` 或 `LoadMenuW`）和挂载函数 `SetMenu`。仅有 `SetMenuItemInfoA` 不能证明会加载菜单。对照实际画面确认菜单生效。画面有菜单却没有命中时，追踪播放器实际加载的模块和菜单来源，未查明前保留原件并说明缺口。

# 运行时验证

## 用 `SharpKmyIO.FSEx` 核对主包

用同版游戏的 `common.dll` 和 `SharpKmyCore.dll`，先确认原包能读，再在独立进程中用相同设置验证成品，避免复用原包索引。

1. 按播放器启动逻辑调用 `SharpKmyBase.StdResourceServer.SetDataVersion(dataVersion)`，再调用 `SharpKmyIO.FSEx.initializeResourceFileInfo(rbpackPath)`。例如 `2.5.1` 使用 `256`，不要把该值套到其他版本。遗漏初始化可能导致路径查询返回 `False` 或空字节。
2. 从原包索引选一个已知贴图和实际使用的尾段字体。对每条路径调用 `existsResourceFile` 和 `readResourceFileAllBytes`，未改贴图与原包比对，替换字体与目标字体比对。若字体在 ZIP 内，改用 `RbPack` 实例的 `read_member("font.ttf")` 回读。
3. 原包也读不到时先核查依赖、版本和路径写法。仅成品失败时，检查 ZIP 长度变化后所有尾段路径是否按新绝对偏移重新编码。修复后重新执行文件校验和原生读包。

## 隔离副本启动、日志与截图验收

1. **隔离副本**：在独立游戏副本中覆盖交付产物，使用独立的空白测试存档，保留用户原目录和旧档。
2. **核查 `data/bakinplayer_log.txt`**：
   - 确认 `kmyGfx::Font::initialize()->success`；
   - 确认 `FS::initialize()` **之后**无新增 `Texture is not found` 与 `NullReferenceException`（注意：部分工程在 `FS::initialize()` 之前可能存在原版自带的未打包模板 `badpath texture`，应与原版对照区分）。
3. **目视截图核对**：启动进入主标题与首个可交互/对白界面，截取真实窗口画面经 `ws.emitImage()` 检查与改动相关的项目：
   - 已处理的顶部菜单在实际运行的渲染后端显示目标语言，未运行的后端单独标明；
   - 界面贴图完整，无大面积白框或红色 `ERROR` 缺失占位图；
   - 对话文本清晰流畅，无方框缺字或异常变体选择符；
   - 小号 HUD / 布局文字（`scale < 0.8` 处）字重自然，无明显断笔、锯齿或严重裁切。
4. **复验与交付** 发现问题时按 [主技能](../SKILL.md) 修复并重建，再用最终产物复验。日志、截图和测试存档留在工作区，不放入交付目录。
