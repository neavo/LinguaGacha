本文提供 Unity 四类字体体系决策与排雷、Mono/IL2CPP 代码审计与硬编码写回、常见版本框架高发雷区及独立副本实机排障协议，配合主技能 [SKILL.md](../SKILL.md) 执行。

# 四类字体体系决策与排雷

## 选字基准与加工边界

- **复用优先**：同包或同游戏已内置 100% 覆盖目标语言的字库时优先复用；同一容器内多个 `Font` 槽位需要相同字库时，复用单个 `Font` 资产引用，避免重复内嵌导致补丁成倍膨胀。
- **离线默认字源**：需新增目标语言字体时，默认使用宿主 `ws.fontsDirectory` 下的完整 `LGBaseFont-Regular.ttf` / `LGBaseFont-Bold.ttf`（标准静态 TTF，覆盖中/日/韩/欧美/俄/越/阿/泰等主流语种与全角标点；其 `COLR` v1 表仅覆盖 Emoji，不影响常规正文字符），**不擅自联网拉取未知外部字体**。
- **加工边界**：默认原样使用完整字体以保留玩家自由输入与多语兼容；仅在以下实证场景加工字体：
  - 外源字体为可变字体（含 `fvar` 表）时，用 `fontTools.varLib.instancer` 实例化为静态 TTF；
  - 老版本 Unity 实机核验确实拒收 `COLR` v1 表时，定点剥离 `COLR`/`CPAL`（保留 `vhea`/`vmtx` 防破坏竖排）；
  - 确认无玩家自由输入且容器存在硬体积上限时，才谨慎子集化并覆盖全部译文、常用字集与必要假名/ASCII。

## 现代动态 TMP 3.x（Unity 2019+）

特征字段为 `m_FaceInfo`、`m_GlyphTable`、`m_FallbackFontAssetTable` 与 `m_AtlasPopulationMode=1`：

- **全链核查局部绑字**：同时检查全局 `TMP_Settings.m_fallbackFontAssets` 与**每个实际显示译文的 UI 组件所绑定的局部字体**，防止孤立组件绑定纯日文字体导致缺字。
- **警惕日标/中标异体混排**：JP 静态预烘焙图集常覆盖 60%–70% 译文汉字，仅把中文字体挂在后备链会造成同句大面积日标混排；优先将主字体切为动态中文字体，或清空原主字体中与中文重叠的字形。
- **跨包合并防循环依赖**：若中文字体包反向引用原日文字体包的 Shader 或 Fallback，不可建立双向跨包引用；须内联迁移对象进目标包并依次完成 4 项修正：
  1. 截断 `Font.m_FallbackFonts`，防止递归拉入未用字重白涨十余 MB；
  2. 清空拷入 `TMP_FontAsset` 的反向 `m_FallbackFontAssetTable`；
  3. 重映射 `externals`、`types` 与 `Material` Shader 的 `m_FileID`；
  4. 重建 `AssetBundle.m_PreloadTable` 与 `m_Container` 的 `preloadIndex`/`preloadSize`。

## 旧版静态 TMP 1.x（Unity 2017–2018）

特征字段为 `m_fontInfo`、`m_glyphInfoList` 与 `fallbackFontAssets`，不含 `atlasPopulationMode`：

- **实证坐标系与材质参数**：离线重建 SDF 图集前，先用像素采样实证图集坐标方向（常见 `m_glyphInfoList.y` 为 top-down、Texture2D 字节为 bottom-up），并核对材质 `_GradientScale`、`Padding` 及共享同一图集的 bold 等衍生材质。
- **绕开巨型 `.resS`**：原图集外置在数百 MB `.resS` 流文件中时，采用**内联 `image data` + 清空 `m_StreamData`** 策略，避免改写流文件。
- **保留假名与防混排**：避免粗暴清空原主字库全部假名导致旧存档或未译提示变方框；同时核查其他直接绑定日文字体的控件防阴阳字混排。

## Legacy 动态 `Font`

特征为 `UnityEngine.Font`、`m_CharacterRects` 为空且内嵌 `m_FontData`：

- 用 `fonttools` 读取内嵌 `.ttc` 字体集合时须传 `fontNumber`（或使用 `TTCollection`）。
- 替换前后对比 `m_Ascent`、`m_Descent`、`m_LineSpacing` 比例；差距较大时须实机核验对话与注音是否垂直偏位或裁切。

## 自定义位图字图

特征为 `Texture2D` 字图搭配 `TextAsset` 字符索引表：

- **先目视确认原图**：导出原图样本核对字形朝向（如逆时针旋转 90°）、配色描边与特殊图符（如 `*` 映射 `♡`）。
- **剥离控制符与安全覆盖**：生成新字符表前先剥离脚本控制符，避免浪费网格槽位；仅对已核实的特殊图符复用原图块，其余 ASCII 与译文统一同向渲染，严禁对未收录 ASCII 做硬查原表导致崩溃。
- **完整 DXT Mipmap 写回**：原贴图含 `<4px` 的 DXT 压缩层级时，`Texture2D.set_image` 会提前截断 mipmap；应逐级调用 `Texture2DConverter.image_to_texture2d` 拼接并校验总字节数等于 `m_CompleteImageSize`。

# 代码审计、硬编码写回与常见框架

## Mono 程序集与 IL 改写

- **消费代码审计**：用 `dnfile` + `dncil` 遍历 `TypeDef → MethodList` 的 `ldstr` 指令，定位硬编码显示文案、查找键（如日文角色名或效果名）及框架控制码正则，并结合宿主对象 `m_IsActive` 排除停用调试组件。
- **谨慎改写 DLL**：仅在字面量必须修改或键值合一必须在显示调用点映射时改写程序集，并遵守四条约束：
  1. 程序集解析目录须包含完整 `Managed/*.dll`，**严禁带入 `.xml` 文档文件**；
  2. `dncil` 偏移包含方法头（Tiny 1B / Fat 12B），匹配指令点须同时校验 `OpCode` 与原文内容，不依赖单一硬编码偏移；
  3. 在显示调用点插入映射函数时，**原地覆写原调用槽并在其后插入原调用**，防止破坏分支跳转偏移；
  4. 写回后重读 DLL 校验全部方法体指令与 `AssemblyReferences` 完整性。

## IL2CPP 元数据原地覆写

- 修改 `global-metadata.dat` 字符串槽时，UTF-8 字节长度不得超出原槽长度；超出时改用更凝练的等价译文。
- 补空格对齐前须核对对应文本组件的 `m_HorizontalAlignment`，左对齐禁止左侧补空格造成视觉右移。

## 常见版本与框架高发雷区

- **Unity 3.x/4.x（v9）与 UnityScript**：
  - `Assembly-UnityScript.dll` 的 PE `Module.Name` 无 `.dll` 后缀，会触发 `TypeTreeGeneratorAPI` 后端查表失败，审计改用 `dnfile` 按字段签名排查。
  - `UnityPy` 保存 v9 文件会将 `data_offset=4096` 缩为 16 字节对齐；实机加载异常须对照恢复原偏移布局。
- **Unity 6000.3+ / IL2CPP v39**：
  - `TypeTreeGeneratorAPI 0.0.10` 不支持 metadata v39；优先依赖自带完整类型树的 `.bundle` 直读，需要审计硬编码逻辑时直接分析 `GameAssembly.dll` 与 `global-metadata.dat`。
- **Unity Localization**：
  - Addressables 内的 `SharedTableData` 与多语 `StringTable` 按 `m_Id`/`m_Key` 对齐；`SharedTableData` 含 `[SerializeReference]`，靠 `.bundle` 自带类型树直接读取。
  - 识别 `dummy` 占位槽；体验版常在 `ConfigView` 或启动器中将可选语言硬编码锁死为单语（如仅保留 `["ja"]`），务必核实目标 Locale 未被锁死。
- **Utage（宴）**：
  - `AdvImportBook` 说话人键（`Arg1`）兼作立绘/语音查找键不得改动，角色显示名改写 `AdvChapterData` 角色表全部表情行的 `NameText`。
  - 核对 `LanguageManager` 的 `language='Auto'` + `defaultLanguage='English'`（防中文系统回退未译英文列）以及 `UguiLocalize` 运行时用 `SystemText` 覆写静态 UI 文本的行为；二维表按列全扫防漏 `CgCategolly` 等稀疏列。
- **RPG Maker Unite**：
  - `EventSO` 指令 `code=405`/`401` 常混写开发备注，须结合事件名甄别。
  - 多个 UI prefab bundle 常重复内嵌完整字库，改写前先确认是否运行时启用或被数据库覆写，避免补丁暴涨。
- **Naninovel**：
  - `.nani` 脚本仅提取可见正文与姓名标签显示名，保留命令、参数名、角色 ID、插值、富文本外壳与存档键不变。
  - 资源已译而界面不变时，排查 `[ManagedText]` / `ManagedTextProvider` 注册与语言刷新，以及静态构造函数将原文复制到数组/字典导致的缓存未刷新。

# 独立副本实机排障协议

1. **隔离副本与清理旧档**：在独立副本目录覆盖译文并删除测试存档与临时语言配置（部分游戏在 `PlayerPrefs` 注册表或存档中缓存语言设置）；遇启动异常先同环境运行未修改原版对照。
2. **必检运行日志 `Player.log`**：
   - Windows 标准路径为 `%USERPROFILE%\AppData\LocalLow\<Company>\<Product>\Player.log`（`<Company>` 与 `<Product>` 见 `<游戏名>_Data/app.info`）；Unity 3.x–5.x 位于 `<游戏名>_Data\output_log.txt`。
   - 重点检索三类错误：TMP 缺字警告（含缺失码点、字体资产名与文本对象名）、Addressables/AssetBundle 报错（`CRC Mismatch`、`Unable to read header`、`InvalidKeyException`）以及程序集脚本异常（`TypeLoadException`、`MissingMethodException`、`NullReferenceException`）。
3. **画面核验与交付清洁**：逐一核对主界面、设置页、首段对白与姓名栏、物品/技能说明、加载提示与弹窗；后台抓图遇 D3D11/D3D12 黑屏时切换前台可见核验并结合 `Player.log` 确认；正式交付严禁夹带测试存档或日志文件。
