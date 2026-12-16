import { Type, type Static } from "typebox";

import { AGENT_DOCUMENT_MAX_BYTES } from "../../../shared/agent";
import {
  PROJECT_ITEM_PUBLIC_SCHEMA,
  PROJECT_ITEM_MANUAL_UPDATE_SCHEMA,
} from "../../../domain/item";

import { PROMPT_KINDS, TRANSLATION_PROMPT_SLICE_SCHEMA } from "../../../domain/prompt";
import { IMPORT_INHERITANCE_MODES } from "../../../shared/translation-inheritance";
import {
  QUALITY_RULE_KINDS,
  QUALITY_RULE_BUSINESS_SCHEMAS,
  TEXT_PRESERVE_MODES,
  type QualityRuleKind,
} from "../../../domain/quality";

/** 所有更新与删除变更清单共用的乐观锁对象指纹约束。 */
export const AGENT_WORKSPACE_FP_SCHEMA = Type.String({
  minLength: 1,
  description: "从当前快照原样复制对象指纹，提交时用它检查对象是否已变化。",
});
const NON_NEGATIVE_INTEGER_SCHEMA = Type.Integer({ minimum: 0 }); // 条目行号与元信息计数的共用非负整数约束。

/** 显式选择模型可读字段，避免格式私有元数据随公开条目结构进入工作区。 */
export const AGENT_WORKSPACE_ITEM_SCHEMA = Type.Object(
  {
    item_id: PROJECT_ITEM_PUBLIC_SCHEMA.properties.item_id,
    fp: AGENT_WORKSPACE_FP_SCHEMA,
    src: PROJECT_ITEM_PUBLIC_SCHEMA.properties.src,
    dst: PROJECT_ITEM_PUBLIC_SCHEMA.properties.dst,
    name_src: Type.String({ description: "说话人原文；无姓名时为空字符串。" }),
    name_dst: Type.String({ description: "说话人译文；无姓名时为空字符串。" }),
    file_path: PROJECT_ITEM_PUBLIC_SCHEMA.properties.file_path,
    row_number: NON_NEGATIVE_INTEGER_SCHEMA,
    status: PROJECT_ITEM_PUBLIC_SCHEMA.properties.status,
  },
  { additionalProperties: false },
);

export type AgentWorkspaceItem = Static<typeof AGENT_WORKSPACE_ITEM_SCHEMA>;

// 与共享校对联合类型保持一致，按规则限定字段和证据形状。
const proofreading_warning_schema = Type.Union([
  Type.Object(
    {
      code: Type.Literal("FOREIGN_CHAR_RESIDUE", { description: "译文残留源语字符。" }),
      target_field: Type.Enum(["dst", "name_dst"]),
      fragments: Type.Array(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      code: Type.Literal("TEXT_PRESERVE", { description: "文本保护片段与原文不一致。" }),
      target_field: Type.Enum(["dst", "name_dst"]),
      source_fragments: Type.Array(Type.String()),
      translation_fragments: Type.Array(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      code: Type.Enum(["PUNCTUATION_MISMATCH", "GLOSSARY"], {
        description: "`PUNCTUATION_MISMATCH` 标点不一致；`GLOSSARY` 术语未按预期应用。",
      }),
      target_field: Type.Enum(["dst", "name_dst"]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      code: Type.Enum(["SIMILARITY", "LINE_COUNT_MISMATCH"], {
        description: "`SIMILARITY` 译文与原文过度相似；`LINE_COUNT_MISMATCH` 行数不一致。",
      }),
      target_field: Type.Literal("dst"),
    },
    { additionalProperties: false },
  ),
]);

/** 工作区校对警告快照记录，聚合单条目的告警列表与术语命中情况。 */
export const AGENT_WORKSPACE_WARNING_SCHEMA = Type.Object(
  {
    item_id: AGENT_WORKSPACE_ITEM_SCHEMA.properties.item_id,
    warnings: Type.Array(proofreading_warning_schema),
    glossary_applications: Type.Array(
      Type.Object(
        {
          entry_id: Type.String(),
          src: Type.String(),
          dst: Type.String(),
          case_sensitive: Type.Boolean(),
          fields: Type.Array(
            Type.Object(
              {
                source_field: Type.Union([Type.Literal("src"), Type.Literal("name_src")]),
                target_field: Type.Union([Type.Literal("dst"), Type.Literal("name_dst")]),
                applied: Type.Boolean({ description: "该字段译文是否命中对应术语译文。" }),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type AgentWorkspaceWarning = Static<typeof AGENT_WORKSPACE_WARNING_SCHEMA>;

const UPDATE_MIN_PROPERTIES = 3; // 身份、指纹与至少一个待更新字段

/** 翻译条目增量更新记录，省略字段保持原值。 */
export const AGENT_WORKSPACE_ITEM_UPDATE_SCHEMA = Type.Object(
  {
    item_id: PROJECT_ITEM_PUBLIC_SCHEMA.properties.item_id,
    fp: AGENT_WORKSPACE_FP_SCHEMA,
    ...PROJECT_ITEM_MANUAL_UPDATE_SCHEMA.properties,
  },
  {
    additionalProperties: false,
    minProperties: UPDATE_MIN_PROPERTIES,
    description: "提供对象身份、指纹和至少一个待修改字段，省略的字段保留当前值。",
  },
);

/** 提示词只读快照对象，按提示词种类索引指纹与正文。 */
export const AGENT_WORKSPACE_PROMPTS_SCHEMA = Type.Object(
  Object.fromEntries(
    PROMPT_KINDS.map((kind) => [
      kind,
      Type.Object(
        { fp: AGENT_WORKSPACE_FP_SCHEMA, text: TRANSLATION_PROMPT_SLICE_SCHEMA.properties.text },
        { additionalProperties: false },
      ),
    ]),
  ),
  { additionalProperties: false },
);

/** 单类提示词正文的更新记录。 */
export const AGENT_WORKSPACE_PROMPT_UPDATE_SCHEMA = Type.Object(
  {
    kind: Type.Enum(PROMPT_KINDS),
    fp: AGENT_WORKSPACE_FP_SCHEMA,
    text: TRANSLATION_PROMPT_SLICE_SCHEMA.properties.text,
  },
  { additionalProperties: false },
);

/** JSONL 校验字段结构，工程层再校验正文与指纹。 */
export const AGENT_WORKSPACE_KNOWLEDGE_UPDATE_SCHEMA = Type.Object(
  {
    fp: AGENT_WORKSPACE_FP_SCHEMA,
    text: Type.String({
      description: `整篇最终正文，UTF-8 编码不超过 ${AGENT_DOCUMENT_MAX_BYTES / 1024 / 1024} MiB。`,
    }),
  },
  { additionalProperties: false },
);

/** 快照要求全部状态，变更清单只要求指纹和至少一个状态。 */
const QUALITY_RULES_STATE = Type.Object({
  glossary: Type.Boolean({ description: "是否启用术语表。" }),
  text_preserve: Type.Enum(TEXT_PRESERVE_MODES, {
    description: "`off` 关闭、`smart` 内置智能保护、`custom` 仅按自定义正则条目保护。",
  }),
  pre_replacement: Type.Boolean({ description: "是否启用译前替换。" }),
  post_replacement: Type.Boolean({ description: "是否启用译后替换。" }),
  translation_prompt: Type.Boolean({
    description: "是否启用自定义翻译提示词；为 `false` 时 `prompts.translation.text` 不生效。",
  }),
});

/** 质量规则与提示词启用态的增量更新记录。 */
export const AGENT_WORKSPACE_QUALITY_RULES_UPDATE_SCHEMA = Type.Object(
  { fp: AGENT_WORKSPACE_FP_SCHEMA, ...Type.Partial(QUALITY_RULES_STATE).properties },
  {
    additionalProperties: false,
    minProperties: 2, // `fp` 与至少一个状态字段
    description:
      "提供 `project_meta.json` 中 `quality_rules.fp` 和至少一个待修改状态，省略的字段保留当前值。",
  },
);

/** project_meta.json 提供语言、数量、文件顺序、质量规则启用态和知识指纹。 */
export const AGENT_WORKSPACE_PROJECT_META_SCHEMA = Type.Object(
  {
    knowledge: Type.Object({ fp: AGENT_WORKSPACE_FP_SCHEMA }, { additionalProperties: false }),
    source_language: Type.String(),
    target_language: Type.String(),
    quality_rules: Type.Object(
      { fp: AGENT_WORKSPACE_FP_SCHEMA, ...QUALITY_RULES_STATE.properties },
      { additionalProperties: false },
    ),
    counts: Type.Object(
      {
        files: NON_NEGATIVE_INTEGER_SCHEMA,
        items: NON_NEGATIVE_INTEGER_SCHEMA,
        items_with_warnings: NON_NEGATIVE_INTEGER_SCHEMA,
        glossary: NON_NEGATIVE_INTEGER_SCHEMA,
        text_preserve: NON_NEGATIVE_INTEGER_SCHEMA,
        pre_replacement: NON_NEGATIVE_INTEGER_SCHEMA,
        post_replacement: NON_NEGATIVE_INTEGER_SCHEMA,
      },
      { additionalProperties: false },
    ),
    files: Type.Array(
      Type.Object(
        {
          file_path: Type.String({
            description: "工程资产路径，用于关联工程条目与 `sources/<file_path>` 原稿。",
          }),
          file_type: Type.String(),
        },
        { additionalProperties: false },
      ),
      { description: "按工程内文件顺序排列。" },
    ),
  },
  { additionalProperties: false },
);

const CHANGE_SORT_SCHEMA = Type.Integer({
  minimum: -1,
  description: "`-1` 表示追加到末尾。非负值表示从 0 开始的插入位置，超出当前长度时追加到末尾。",
}); // 新增与更新操作共用的目标排序位置。
const QUALITY_RULE_ID_SCHEMA = Type.String(); // 规则条目的稳定标识。
const QUALITY_RULE_SORT_SCHEMA = Type.Integer({
  minimum: 0,
  description: "当前在数组中的位置，从 0 开始。",
}); // 快照中规则条目的当前下标。

/** 每类记录的结构在此生成，system 契约与变更解析使用同一对象。 */
function create_quality_schemas(kind: QualityRuleKind) {
  const fields = QUALITY_RULE_BUSINESS_SCHEMAS[kind].properties;
  return {
    entries: Type.Object(
      {
        id: QUALITY_RULE_ID_SCHEMA,
        fp: AGENT_WORKSPACE_FP_SCHEMA,
        sort: QUALITY_RULE_SORT_SCHEMA,
        ...fields,
      },
      { additionalProperties: false },
    ),
    creates: Type.Object({ ...fields, sort: CHANGE_SORT_SCHEMA }, { additionalProperties: false }),
    updates: Type.Object(
      {
        id: QUALITY_RULE_ID_SCHEMA,
        fp: AGENT_WORKSPACE_FP_SCHEMA,
        ...Object.fromEntries(
          Object.entries(fields).map(([name, schema]) => [name, Type.Optional(schema)]),
        ),
        sort: Type.Optional(CHANGE_SORT_SCHEMA),
      },
      { additionalProperties: false, minProperties: UPDATE_MIN_PROPERTIES },
    ),
    deletes: Type.Object(
      { id: QUALITY_RULE_ID_SCHEMA, fp: AGENT_WORKSPACE_FP_SCHEMA },
      { additionalProperties: false },
    ),
  };
}

/** 四类质量规则的快照与变更清单 Schema 集合。 */
export const AGENT_WORKSPACE_QUALITY_SCHEMAS = Object.fromEntries(
  QUALITY_RULE_KINDS.map((kind) => [kind, create_quality_schemas(kind)]),
) as Record<QualityRuleKind, ReturnType<typeof create_quality_schemas>>;

const FILE_TARGET_SCHEMA = Type.String({
  minLength: 1,
  description: "目标工程资产路径，从 `project_meta.json` 的 `files` 复制。",
}); // 替换、更新与删除共用的目标资产路径字段。

/** 文件变更独立提交，更新只改名、移动或排序。 */
export const AGENT_WORKSPACE_FILE_SCHEMAS = Object.freeze({
  replaces: Type.Object(
    {
      file_path: FILE_TARGET_SCHEMA,
      source_path: Type.String({
        minLength: 1,
        description:
          "单个同格式新来源（文件或游戏目录）。使用本机绝对路径，或以 `uploads/`、`work/` 开头的工作区相对路径；格式须与 `file_path` 一致（来源 `file_type` 为 `null` 时核对扩展名）。",
      }),
      inheritance_mode: Type.Enum(IMPORT_INHERITANCE_MODES, {
        description:
          "`inherit`（格式支持时先按稳定身份精确保留已完成译文，再对其余未命中项按原文继承）或 `none`（清空旧译文重译）。",
      }),
    },
    { additionalProperties: false, description: "用单个同格式新来源整包替换已有资产。" },
  ),
  creates: Type.Object(
    {
      source_path: Type.String({
        minLength: 1,
        description:
          "待加入的文件或文件夹。使用本机绝对路径，或以 `uploads/`、`work/` 开头的工作区相对路径。",
      }),
      file_path: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            '显式指定工程资产路径（须保留原扩展名）；仅限单文件或 `kind: "game"` 游戏，普通文件夹不可填。',
        }),
      ),
      godot_pack_orders: Type.Optional(
        Type.Array(
          Type.Object(
            {
              game_root: Type.String({
                minLength: 1,
                description: "从 `@lg/project` 的 `inspectSources` 结果 `godot_packs` 复制。",
              }),
              ordered_pcks: Type.Array(Type.String({ minLength: 1 }), {
                description:
                  "用户确认的完整外部包覆盖顺序，须包含该游戏当前的全部 `external_pcks`（每个包名一次，后包覆盖前包同名资源）。",
              }),
            },
            { additionalProperties: false },
          ),
          { description: "Godot 游戏至少有两个外部包时必填。" },
        ),
      ),
      inheritance_mode: Type.Optional(
        Type.Enum(IMPORT_INHERITANCE_MODES, {
          description: "`inherit` 用工程现有条目的已完成译文填充新条目，省略时为 `none`。",
        }),
      ),
    },
    {
      additionalProperties: false,
      description: "新增工程资产。",
    },
  ),
  updates: Type.Object(
    {
      file_path: FILE_TARGET_SCHEMA,
      new_file_path: Type.Optional(
        Type.String({
          minLength: 1,
          description: "新的工程资产路径（须保留原扩展名），改变目录即为移动。",
        }),
      ),
      sort: Type.Optional(CHANGE_SORT_SCHEMA),
    },
    {
      additionalProperties: false,
      minProperties: 2,
      description: "提供目标资产和至少一个 `new_file_path` 或 `sort`。",
    },
  ),
  deletes: Type.Object({ file_path: FILE_TARGET_SCHEMA }, { additionalProperties: false }),
});
