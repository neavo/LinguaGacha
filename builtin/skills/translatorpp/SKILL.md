---
name: translatorpp
description: 翻译、审校、分析或修改 Translator++（T++、.trans、.tpp）项目文件前必须加载
---

工程内 Translator++ 原稿经 `generic-package` 封装为 `.generic` 资产，处理 T++ 通用包时同时加载 `generic-package`。若 `project.gameEngine` 对应已有引擎技能（如 `rpgmaker`、`wolfrpg`、`renpy`、`tyrano`、`kirikiri`、`unity`），按需一并加载以辅助判断控制符、变量与依赖。

解析与写回均只依赖 Node 标准能力（JSON 与 `node:zlib` 的 `ZipBuffer`），无需安装额外依赖。

# 来源调查

按材料形态确定处理入口：

|材料形态|识别特征|处理入口|
|---|---|---|
|原始 `.trans` 文件|UTF-8 JSON，含 `project.files` 映射，不属于内置解析器范围|调查结构后按「导入准备」封装为 `.generic`|
|原始 `.tpp` 项目包|ZIP 归档，含 `autosave.json` 与暂存目录，档案注释保存 `{"id":"<projectId>"}`|解压读取 `autosave.json` 调查结构，按「导入准备」封装为 `.generic`|
|正式 T++ 通用包|`.generic` 资产，展开目录含底稿（`source.trans` 或 `source.tpp`）、写回脚本、`README.md` 与 `items.json`|按包内定位说明与当前契约处理或写回|
|旧版迁移包|`.generic` 资产，展开目录含 `source.trans` 且 `items.json` 记录含 `trans_ref` 或 `legacy_file_type`|沿用已有条目，写回按「写回与验证」的旧迁移包规则处理|

调查项目 JSON（`.trans` 正文或 `.tpp` 内 `autosave.json`）时，先统计文件清单、列头与少量样例，再确认以下事实：

- **有效文件范围**：只处理 `project.files` 中实际游戏文件；跳过 `type === "reference"` 的参考表，以及 `project.references`、`project.trash`。
- **多列与生效列规则**：`keyColumn` 默认为 `0`（原文列）。Translator++ 读取和导出译文采用**最右侧非空列优先**，不以初始化遗留字段 `project.indexTranslation` 决定生效列。须核对 `colHeaders` 和各列非空分布，确定已有译文来源及写回目标列。
- **行级旁路数据**：单文件内按 `row_index` 平行对应 `data`、`context`、`tags`、`parameters`、`cellInfo` 与 `comments`。
  - `context[i]` 列出该原文在同一文件内的全部出现地址，用于区分对白、菜单、注释、脚本和资源路径。
  - `tags[i]` 常见颜色标记：`red` 多为高风险/路径/标签/脚本参数，`blue` 多为注释或内部名称，`gold` 多为过滤提示，`aqua` 在历史工具中常标示强制保留待译。色标仅作线索，须结合 `context[i]` 与文本语义判定。
  - `parameters[i]` 存在两种互斥结构，须先区分：元素含 `contextStr` / `translation` 时为「按上下文译文」；含 `start` / `end` / `enclosure` / `lineIndent` 时为解析器定位参数（如 KAG、Ren'Py），**严禁改写**。

# 导入准备

按 `generic-package` 封包流程，在 `work/` 的专用目录中准备以下成员并封装为 `.generic`：

1. **冻结底稿**：原样保存 `source.trans` 或 `source.tpp`，提取结果严格对应这份底稿。
2. **筛选与生成 `items.json`**：
   - 跳过原文为空、`type === "reference"`，以及结合 `context`、`tags` 与对应引擎知识确认不应翻译的技术行。
   - 每条记录保留 `message` 与可选字符串 `name`（无姓名时省略该键），私有定位至少记录 `file_key`、`row_index` 与写入目标策略（如目标列下标）。
   - **已有译文处理**：原文件已含部分译文时，按用户目标二选一——仅续翻未译内容时可跳过已完成行（写回时底稿原样保留）；需要统一审校或术语核查时全量提取，并在资产提交后将底稿已有译文回填为工程条目的 `dst` 与 `PROCESSED`。
   - **混合上下文处理**：同一行既出现于显示位置又出现于技术地址时，若该行 `parameters[row_index]` 不是解析器定位参数，可记录 `context_indexes` 供写回阶段写入按上下文译文（技术地址保持原文或仅覆写显示地址）；若属解析器定位参数，不改写 `parameters`，保守保留原文或整行谨慎取舍。
3. **随包保存恢复材料**：放入可复用的写回脚本及 `README.md`，说明适用技能（`translatorpp`、`generic-package` 及适用引擎技能）、底稿格式（`.trans` / `.tpp`）、目标列约定、定位字段与混合上下文策略。
4. **校验与封包**：按 `generic-package` 完成无损往返与真实译文往返验证，调用 `@lg/generic` 的 `read_generic_items()` 校验记录并用 `pack()` 封包，再交回 `project-operation` 识别与提交。

# 原稿与条目

通用包展开在 `sources/<file_path>/`，条目 `row_number` 与 `items.json` 的数组下标一一对应，私有定位只保留在包内。理解语境时可读取底稿中对应 `file_key` 与 `row_index` 的 `context`、`tags`、`parameters`、`lineBreak` 及 `project.references`。

旧版迁移包保留了历史条目进度，定位字段含义如下：

|字段|含义与定位方式|
|---|---|
|`trans_ref`|`{ file_key, row_index }`，直接定位 `project.files[file_key].data[row_index]`；为 `null` 时结合 `tag`（原文件键）、`legacy_row` 与原文在 `source.trans` 中复核|
|`legacy_file_type`|原资产类型（`TRANS` 或 `NONE`）|
|底稿列与标签|旧迁移包按 `project.indexOriginal` / `project.indexTranslation`（缺省 `0`、`1`）导入；历史 `aqua` 等色标保留在 `source.trans` 中供核对|

# 翻译后检查

译文写入后，对本次写入的条目执行以下检查：

- **控制符与换行**：核对对应引擎控制符、占位符及换行结构；涉及单行/多行约束时对照底稿 `lineBreak` 与原文换行。
- **技术键与资源路径**：结合底稿 `context` 复核疑似文件名、标签名、脚本标识或查找键的条目，避免误译导致游戏回注失败。
- **混合上下文**：同一原文在多个 `context` 承担不同语义或混有技术地址时，核对是否按上下文隔离处理。

# 写回与验证

## 状态与目标值对齐

消费同一工程版本的 `items/entries.jsonl` 与 `generateFiles()` 返回的写回输入（`<writeback.input_path>/<file_path>/items.json`），以 `file_path` 和 `row_number` 对齐完成状态与最终文本：

|条目状态|写回行为|
|---|---|
|`PROCESSED`|写入写回输入中的最终文本；已完成空译文清空目标译文槽，已完成同文译文照常写回|
|`DUPLICATED`|仅当同文件、同原文、同原名组内存在 `PROCESSED` 条目时写入该译文（写回输入已按此填充），否则按未完成处理|
|其余未完成状态|不修改目标行，保留底稿中的原值与旁路数据|

## 写回规则与保真

- **执行入口**：正式包先阅读检查包内写回脚本源码后再执行；旧版迁移包无内置脚本，结合底稿 `source.trans` 与 `trans_ref` 直接写回。
- **目标列与防右侧遮蔽**：绝不改动原文列（`keyColumn`，默认 `0`），以免破坏 `indexIds` 与回注匹配。写入前核对目标列右侧是否存在非空旧译文——因为 T++ 优先读取最右侧非空列，须按约定写入最右侧目标列、追加新列（同步扩展 `colHeaders` 与 `columns`），或显式清理右侧失效旧列，确保新译文生效。
- **旁路数据保真**：保持 `project` 元数据、`references`、`trash`、`cellInfo`、`comments`、`tags`、`context` 和 `parameters` 的原有结构与数组对齐。写入按上下文译文时，仅更新非定位参数行的 `parameters[row][contextIndex]`（含 `contextStr` 与 `translation`），绝不覆写含 `start` / `end` / `enclosure` / `lineIndent` 的定位参数。
- **`.tpp` 封包保真**：写回 `.tpp` 时基于原底稿 `ZipBuffer` 替换 `autosave.json`，保留其余暂存成员与 ZIP 档案注释（T++ 强依赖注释解析项目 ID）：

```js
import { readFile, writeFile } from 'node:fs/promises';
import { ZipBuffer } from 'node:zlib';

const zip = new ZipBuffer(await readFile('sources/demo.tpp.generic/source.tpp'));
zip.addSync('autosave.json', Buffer.from(JSON.stringify(updatedTrans), 'utf8'));
await writeFile('work/demo.tpp', zip.toBufferSync()); // 自动逐字节保留原档案注释
```

- **读回验证**：重新解析产物（`.trans` 或 `.tpp` 内的 `autosave.json`），核对 JSON 合法性、已完成行按「最右侧非空列」规则读取的生效译文、未完成行与原文列未变、旁路数组完好；`.tpp` 额外核对输出 ZIP 的 `comment` 非空且保留原 `id`，其余暂存成员未受损。

# 交付说明

- **仅单语交付**：T++ 资产仅交付单语 `.trans` 或 `.tpp`，不生成双语目录。
- **恢复格式后缀**：正式包去掉末尾 `.generic`；带避让后缀的包（如 `game.trans_2.generic`）按底稿成员恢复为 `.trans` 或 `.tpp`。
- **使用与限制说明**：
  - `.trans` 文件需在保留对应暂存目录（`project.cache.cachePath`）的原 Translator++ 环境中导出游戏，或经 T++「导入译文」合并；跨设备直接导出需要 `.tpp` 完整项目包。
  - 若存在跳过的参考表/技术行、混合上下文处理、目标列调整或未决条目，在交付时向用户说明覆盖范围。
