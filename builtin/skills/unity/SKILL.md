---
name: unity
description: 翻译、审校、分析、修改 Unity 或 Naninovel 游戏前必须加载
---

内置解析器不识别 Unity 游戏，游戏内可译文本经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖 Mono（含旧版 UnityScript）与 IL2CPP 构建、散装资源与 `data.unity3d`、Addressables 1.x/2.x 及 `StreamingAssets` 外置数据。四类字体体系适配、代码审计与硬编码写回、常见版本框架雷区及实机排障按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 构建形态与资源容器

先核对游戏根目录特征与容器布局，再确定读取入口。若 `inspectSources` 误把 `StreamingAssets/data.bin` 等文件判成其他引擎归档，以根目录 `UnityPlayer.dll` 与 `<游戏名>_Data/` 为准：

|材料形态|常见位置与特征|处理原则|
|---|---|---|
|Mono 构建|`<游戏名>_Data/Managed/Assembly-CSharp.dll`（Unity 3.x/4.x 常含 `Assembly-UnityScript.dll`）|脚本类型与消费代码来自 `Managed/` 下程序集|
|IL2CPP 构建|根目录 `GameAssembly.dll` + `<游戏名>_Data/il2cpp_data/Metadata/global-metadata.dat`|脚本元数据与硬编码字面量位于这两个文件|
|主资源容器|`<游戏名>_Data/data.unity3d`，或散装 `mainData`、`globalgamemanagers`、`level*`、`sharedassets*.assets`、`resources.assets`|常剥离内置类型树；核对同名资源跨容器加载优先级|
|Addressables 资源|`StreamingAssets/aa/` 下 `*.bundle` 与 `catalog.json`（1.x）或 `catalog.bin`+`catalog.hash`（2.x）|`.bundle` 通常自带完整类型树；改写后须同步更新 `catalog`|
|外置数据与脚本|`StreamingAssets/` 下的自定义归档、SQLite 数据库（`Plugins/sqlite3.dll` 为强信号）或明文 JSON/CSV/脚本|结合程序集消费代码确认格式与密钥后纳入 `.generic`|
|独立说明文档|根目录 `README.txt`、制作人员名单等纯文本|核验编码后按内置文本独立导入，不并入游戏通用包|
|流数据与媒体|`.resS`、`.resource`、贴图、音频、视频、原生运行库|默认原样保留，不提取图内文字与音视频|

## 文本来源与判断原则

|来源|特征与典型载体|提取与判断原则|
|---|---|---|
|`MonoBehaviour` 序列化字段|对白表、本地化表、技能与物品 ScriptableObject 等正文主体|**优先直读自带完整类型树，无需先解引用 `m_Script`**；多语言表语言编号非跨游戏标准，须从实际记录确认并写回同槽；二维表按列全扫非空值，防抽样漏掉稀疏展示列|
|`TextMeshProUGUI.m_text`、`UnityEngine.UI.Text.m_Text`|界面静态文字（旧版 Unity 3.x/4.x 为 `GUIText` / `TextMesh`；注意首字母大小写）|核对消费代码与宿主 `m_IsActive`，排除运行期动态覆写与编辑器占位模板|
|`TextAsset.m_Script`|CSV、JSON、TSV、自定义指令脚本、`.nani` 剧本，或帧表/字库索引/二进制|不可跳过审计，须按实际内容与消费代码分类，零星源语言字符不证明是正文|
|程序集硬编码字符串|Mono 在 `Assembly-CSharp.dll` 的 `#US` 堆；IL2CPP 在 `global-metadata.dat`|Mono 用 `dnfile` + `dncil` 查 `ldstr` 引用，IL2CPP 在 `GameAssembly.dll` 反查引用函数；排除日志、异常消息与内部键|

## 定稿前必核三项

- **运行时生效链路**：
  - 多语言表存在目标语言槽、或设置 Prefab 语言按钮 `m_IsActive=True`，**绝不代表运行时可切换**。
  - 沿启动与语言选择代码核实目标槽位实际生效，排查体验版单语锁、`Auto → defaultLanguage` 回退及主资源与 Addressables 同名实例覆盖。
- **全集合与字段归组**：
  - 可在 `get_raw_data()` 中搜源语言 UTF-8 字节发现入口，但字符扫描只提供线索；确认目标类型后须检查同类对象完整字段（如 `Mute` 等纯拉丁/纯汉字 UI 同样可能需要处理）。
  - 统计归组候选字段时保留字段名、仅归一化数组下标，避免合并 `Text`、`Name` 与控制字段丢失判断依据。
- **字体初筛与未解密边界**：
  - 同步盘点字体体系（TMP 3.x、静态 TMP 1.x、Legacy `Font` 或自定义位图字图）、全局 `TMP_Settings` 与各 UI 局部绑定字体。
  - 未能解密验证的高熵外置数据或加密 `TextAsset` 归为未决范围并在交付说明披露，不得仅凭文件名断言不含文本。

# 导入准备

## 环境依赖与底层原语

使用前经 `@lg/uv` 核对共享 Python 环境：必选 `UnityPy>=1.25.4`；按需补齐 `TypeTreeGeneratorAPI>=0.0.10`（缺内置类型树）、`spookyhash>=2.1.2`（更新 2.x `catalog.hash`）、`fonttools`（字形 `cmap` 审计）：

```js
import { uv } from "@lg/uv";

const missing = uv.missing(["UnityPy>=1.25.4", "TypeTreeGeneratorAPI>=0.0.10", "fonttools"]); // 按需增删可选包
if (missing.length) await uv.run(["add", ...missing]);
```

所有确定性类型树读写、容器校验与 Addressables 目录更新统一使用 [scripts/typetree.py](scripts/typetree.py) 与 [scripts/catalog.py](scripts/catalog.py)（两模块互不依赖，非 Addressables 游戏无需拷贝 `catalog.py`）。从 `read_skill` 返回的 `base_url` 复制所需模块到工作目录，封包时随写回脚本一并打入 `.generic`：

```js
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("work/py", { recursive: true });
await copyFile(new URL("scripts/typetree.py", base_url), "work/py/typetree.py");
await copyFile(new URL("scripts/catalog.py", base_url), "work/py/catalog.py"); // 仅 Addressables 需要
```

两模块核心接口契约如下：

|模块|导出接口|契约与硬约束|
|---|---|---|
|`typetree.py`|`load_generator`、`get_generated_nodes`|初始化 Mono/IL2CPP 生成器并按真实程序集键名缓存生成节点，规避 IL2CPP 下 `get_nodes_up` 必崩缺陷|
|`typetree.py`|`repair_generated_tree`、`read_monobehaviour`|内置类型树优先；缺失时修复列表与 `m_Enabled` 对齐、按 `unserialized_fields` 裁剪并拒绝生成树多态引用，返回 `(tree, nodes)` 并校验完整长度与 `m_Script` 头部|
|`typetree.py`|`dump_nodes`、`load_nodes`|将已验证节点序列化为 JSON 冻结入 `.generic` 并还原，使写回阶段彻底脱离生成器与游戏程序集|
|`typetree.py`|`script_info`、`load_container`、`save_container`|安全跳过 Missing Script（返回 `None`）；保持单容器字节流资产名一致；统一保存 `BundleFile` 与 `SerializedFile`|
|`typetree.py`|`verify_container`|独立只读门禁：重载落盘原/新容器，断言压缩标志、`externals`、流数据与全部未改对象零变动，并对改动/新增对象执行完整长度与 `m_Script` 核对|
|`catalog.py`|`bundle_crc32`、`catalog_hash`、`read_catalog`、`update_catalog`、`verify_catalog`|统一读写 1.x `catalog.json` 与 2.x `catalog.bin`+`catalog.hash`，同步大小、非零 CRC 与 `.hash` 并执行独立只读核验|

最小提取固化、写回与校验骨架：

```python
from pathlib import Path
from typetree import (
    dump_nodes, get_generated_nodes, load_container, load_generator,
    load_nodes, read_monobehaviour, save_container, verify_container,
)
from catalog import update_catalog, verify_catalog  # 仅 Addressables 需要

# 提取与节点固化（对象自带类型树时无需调用 load_generator）
gen = load_generator(sf.unity_version, game_dir=game_root)
tree, nodes = read_monobehaviour(obj, get_generated_nodes(gen, assembly, fullname), unserialized_fields=())
frozen_json = dump_nodes(nodes)  # 冻结入 .generic，写回阶段零依赖生成器

# 独立写回与只读门禁
env, frozen = load_container(orig_path), load_nodes(frozen_json)
tree, nodes = read_monobehaviour(target_obj, frozen)
target_obj.save_typetree(tree, nodes=nodes)
Path(out_path).write_bytes(save_container(env))
verify_container(orig_path, out_path, expected_changed=[(sf_name, str(pid))], nodes_by_key={(sf_name, str(pid)): frozen})

# Addressables 同步更新并核验（键优先传相对 StreamingAssets/aa/ 路径）
update_catalog(orig_cat, {rel: out_bundle}, orig_bundles={rel: orig_bundle}, out_catalog_path=out_cat)
verify_catalog(orig_cat, out_cat, out_aa_root, expected_changed=[rel])
```

## 类型树探测与对象定位

- **内置类型树优先**：先查 `obj.serialized_type.node`，自带完整类型树时直接调用 `read_monobehaviour(obj)`（失败须保留原错误先查原因），缺失时再用生成器。
- **代表样本探测纪律**：
  - 每种候选类型先用代表样本验证，**涉及列表须包含非空列表样本**（空列表与空串字节相同，仅测空列表会产生假绿）。
  - 探测前登记已试类型与样本条件，成功与失败均记录；同版本、程序集、类型与布局下的已知失败只汇总对象，不反复盲试。
  - 解析失败时先核对对象身份、脚本引用与类型树三者一致，再逐字段记录读取位置定位首个读偏字段。
- **不序列化字段与版本边界**：
  - 确认程序集字段不参与 Unity 序列化（如多维数组 `Node[,] grid`）后，按从根节点子字段起以 `.` 连接的路径传入 `unserialized_fields`（如 `("grid",)`、`("settings.cells",)`；未命中报错，自带类型树时不传）；不按游戏类名硬编码特例，也不放宽长度检查。
  - 含 `[SerializeReference]` 的生成节点会被拒绝，按类型记录转单独调查；Unity 6000.3+ / IL2CPP v39 及 `Assembly-UnityScript.dll` 的降级策略见 [runtime-compat.md](references/runtime-compat.md)。
- **对象坐标与外部引用**：
  - `path_id` 仅在所属序列化文件内唯一，对象坐标统一为 `(assets_file.name, str(path_id))`（跨容器带相对路径）；**凡写入 JSON 或经 JS 传递的 `path_id` 一律用十进制字符串**，防 64 位整数静默截断。
  - `script_info(obj)` 解引用失败时按 `head.m_Script.m_FileID` 排查：`0` 指向当前文件，否则指向当前文件 `externals[m_FileID - 1]`（常见 `Resources/unity default resources`），加载缺失依赖后再解析。

## 分包与底稿冻结粒度

- **同容器合包、独立载体拆包**：同一物理容器内的修改合入同一 `.generic` 共同写回，禁止拆包互相覆盖；互不耦合载体（如 Addressables 与 `global-metadata.dat`）独立分包，资产 `file_path` 保持扁平。
- **严禁整包冻结大主包**：几 MB 以内的小容器可直接冻结入 `.generic`；数十至数百 MB 的大容器（如 `data.unity3d`、`resources.assets`、大字体 `.bundle`）**不整包塞入 `.generic`**，仅冻结 `items.json`、固化节点 JSON、写回脚本与原容器 SHA-256，并将原游戏目录记入 `project-knowledge.md`「本地路径」。
- **严禁夹带共享字体与无关文件**：不得把宿主共享 TTF、无关 `Managed/*.xml` 或已剔除的孤儿 `.bundle` 打入 `.generic`；需新增字体时在写回脚本运行时接收外部字体路径（默认 `ws.fontsDirectory`）。

# 原稿与条目

- **保持语序与说话人绑定**：剧情对白与事件脚本按原播放顺序提取并绑定说话人 `name`，**禁止按全文去重合并打散语境或拆离说话人**；仅纯重复 UI 短词在确认无多义冲突时可按用途归组。
- **显示名与查找键分离**：角色名、技能名或表键兼作立绘、语音、脚本路由或存档键时保留原键值，仅翻译显示列或在显示调用点映射，并保证同一名称在全工程译文一致。
- **富文本、占位符与注音**：保留 TMP 富文本外壳（`<color=...>`、`<size=...>`、`<sprite=...>`、`<br>`）与格式占位符（`{0}`、`{0:N0}`、`%s`），结合消费代码配置 `text-preserve`；普通日语振假名（如 `<r=读音>汉字</r>`）剥离合句，仅双关或异读保留结构并同步翻译。
- **指令脚本与结构硬约束**：`.nani` 等高密度指令型 `TextAsset` 可保留命令与控制标签在原位、按字符区间切出纯可见正文，写回时断言指令序列不变；存在固定行数或原地覆写字节上限（如 `global-metadata.dat`）时，在私有定位或工程知识中前置标明约束。

# 翻译后检查

译文写入后，对**全部将写回的条目（含 `RULE_SKIPPED` 透传项）**批量执行以下检查：

|检查项|方法|处理|
|---|---|---|
|控制符、富文本与注音|核对富文本标签闭合、格式占位符序列不变、无残留日语振假名与非法转义/多余 `\t`/`\r`|补回丢失或错位标签，剥离残留振假名|
|行数与字节硬约束|校验固定行数脚本的行数、`global-metadata.dat` 等原地覆写槽的 UTF-8 字节上限与对齐方式|按边界收短译文或调整折行，严禁越界截断|
|全样式字体链 `cmap` 覆盖|遍历全部实际渲染译文的 TMP 字体、全局 `TMP_Settings`、Legacy `Font`（`.ttc` 传 `fontNumber`）及自定义字图，用最终译文全字符集核对 `cmap` 与异体字形占比|存在缺字或大面积日标/中标混排时按 [runtime-compat.md](references/runtime-compat.md) 适配字体，**不得扭曲译文迁就缺字**|
|角色名一致与排版抽查|核对角色显示名与查找键/多处 UI 一致，核查中文禁则标点（如 `LineBreaking` 表）与长句行宽|统一分歧译名，必要时补充中文禁则或微调长句|

# 写回与验证

## 1. 重建与独立机械核对

1. **双往返与独立重建**：封包前对代表样本验证原样往返（`save_typetree(tree, nodes=nodes) == obj.get_raw_data()`）与真实译文往返；正式交付脱离 `work/`，仅凭 `.generic` 内材料（大容器辅以「本地路径」，新增字体从 `ws.fontsDirectory` 外部传入）经 `save_container()` 独立生成成品。
2. **容器只读门禁**：`save_typetree` 后 `get_raw_data()` 仍读原始 reader，**必须重载落盘成品**调用 `verify_container()`（无内置类型树的改动 `MonoBehaviour` 须经 `nodes_by_key` 传入固化节点）；若返回值报告 Unity 3.x/4.x（v9）`data_offset` 变化，按 [runtime-compat.md](references/runtime-compat.md) 评估。
3. **Addressables 目录门禁**：涉及 `.bundle` 改动时调用 `update_catalog()`（传入 `orig_bundles` 预检原包大小与 CRC；默认 `preserve_zero_crc=True` 保持原 0 值），再调用 `verify_catalog()` 独立核对落盘产物、未改项与 `catalog.hash`。

## 2. 运行时与字体兼容门禁

**静态读回与机械核对全绿不代表运行时加载与显示正常。** 凡涉及以下任一场景，写回前**必须读取 [runtime-compat.md](references/runtime-compat.md)** 并落实对应约束：

- 替换、跨包合并或离线重建字体（TMP 3.x / 静态 TMP 1.x / Legacy `Font` / 自定义位图字图）；
- 多语言切换、体验版单语锁、`Auto` 语言回退或 `UguiLocalize` 覆盖行为；
- Mono 程序集 / IL2CPP `global-metadata.dat` 改写、Unity 3.x/4.x（v9）兼容或 Naninovel 静态缓存刷新。

## 3. 独立副本实机核验

在独立游戏副本目录覆盖交付文件（清空测试存档，避免旧存档冻结语言或界面布局），按 [runtime-compat.md](references/runtime-compat.md) 的排障协议启动并逐项核验：

1. **核查运行日志**：读取 `Player.log`（Unity 3.x–5.x 为 `output_log.txt`），确认无缺字警告、AssetBundle/Catalog 校验失败或脚本异常。
2. **逐界面画面体检**：核对标题与设置菜单、首段对白与姓名栏、物品/技能说明、加载提示与确认弹窗，确认无方框缺字、无明显日标异体混排、无文本裁切或溢出。
3. **闭环回包固化**：严禁以静态回读或离线拼图冒充实机通过；实机发现并修复问题后，须经 `files.replaces`（`inheritance_mode: "inherit"`）回包固化，再脱离 `work/` 重新交付。

# 交付说明

每次交付都明确说明安装方式、相对路径结构与配套关系：

- 交付产物按源游戏相对路径组织（如 `<游戏名>_Data/...`），安装前先备份原游戏目录，再按原结构覆盖至游戏副本。
- 涉及 Addressables 改动时，明确提示 `catalog.json` 或 `catalog.bin`+`catalog.hash` 必须与改动的 `*.bundle` 成套覆盖，缺一会导致加载校验失败。

此外，只向用户说明本游戏满足条件的项：

|条件|向用户说明|
|---|---|
|修改了字体、界面排版或固定了默认语言槽（如 `Auto` 改为源语言）|提示旧存档可能记录原语言或布局参数，建议开新档或重置设置以完整生效|
|大体积容器增量覆写，或修改了程序集 / `global-metadata.dat`|说明补丁严格对应当前原游戏版本，游戏升级后不可直接覆盖旧补丁|
|存在未处理的贴图文字、未解密的加密主数据或独立外置说明文档|如实列出保持原文或未解密的区域，以及外置文档替换位置与编码变更|
|受环境限制未完成全部界面实机核验|如实区分已机械校验与已实机确认的范围，提示首次运行时核对未覆盖界面与 `Player.log`|
