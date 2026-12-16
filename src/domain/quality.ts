import { check_schema } from "./check-schema";
import { Type, type Static } from "typebox";
import { Errors } from "typebox/value";
import { is_json_record, read_json_record, read_json_boolean, type JsonRecord } from "./json";
import { AppError } from "../shared/error/app-error";

import {
  QUALITY_RULE_MODEL,
  QUALITY_RULE_KINDS,
  is_quality_rule_kind,
  normalize_text_preserve_mode,
  type QualityRuleKind,
  type QualityRuleDatabaseType,
  type QualityRulePresetDirectory,
  type TextPreserveMode,
} from "./quality-kind";
export * from "./quality-kind";

/** 术语表条目的业务字段定义。 */
const glossary_fields = {
  src: Type.String({
    pattern: "\\S",
    description: "在条目原文中匹配的术语（至少含一个非空白字符）。",
  }),
  dst: Type.String({ description: "对应译文中应应用的术语译文。" }),
  info: Type.String({ description: "术语说明，供提示词与人工参考。" }),
  case_sensitive: Type.Boolean({ description: "匹配原文时是否区分大小写。" }),
};
/** 译前与译后替换条目的共用业务字段定义。 */
const replacement_fields = {
  src: Type.String({
    pattern: "\\S",
    description: "字面量或正则源模式（至少含一个非空白字符）。",
  }),
  dst: Type.String({ description: "规则命中后的替换文本。" }),
  regex: Type.Boolean({ description: "为 `true` 时按正则表达式匹配与替换，否则按字面量替换。" }),
  case_sensitive: Type.Boolean({ description: "匹配时是否区分大小写。" }),
};
/** 四类质量规则的纯业务字段 Schema，供存储、预设与工作区契约复用。 */
export const QUALITY_RULE_BUSINESS_SCHEMAS = {
  glossary: Type.Object(glossary_fields),
  text_preserve: Type.Object({
    src: Type.String({
      pattern: "\\S",
      description: "自定义文本保护的正则表达式源模式（至少含一个非空白字符）。",
    }),
    info: Type.String({ description: "规则说明，不参与匹配。" }),
  }),
  pre_replacement: Type.Object(replacement_fields),
  post_replacement: Type.Object(replacement_fields),
};
const optional_identity = { entry_id: Type.Optional(Type.String()) }; // 规则输入可省略项目身份。
const identity = { entry_id: Type.String({ minLength: 1 }) }; // 项目规则必须携带非空的稳定身份。
const GLOSSARY_ENTRY_SCHEMA = Type.Object({ ...glossary_fields, ...optional_identity });
const TEXT_PRESERVE_ENTRY_SCHEMA = Type.Object({
  ...QUALITY_RULE_BUSINESS_SCHEMAS.text_preserve.properties,
  ...optional_identity,
});
const TEXT_REPLACEMENT_ENTRY_SCHEMA = Type.Object({
  ...replacement_fields,
  ...optional_identity,
});
/** 持久化质量规则 Schema，必须携带非空 `entry_id`。 */
const QUALITY_RULE_ENTRY_SCHEMAS = {
  glossary: Type.Object({ ...glossary_fields, ...identity }),
  text_preserve: Type.Object({
    ...QUALITY_RULE_BUSINESS_SCHEMAS.text_preserve.properties,
    ...identity,
  }),
  pre_replacement: Type.Object({ ...replacement_fields, ...identity }),
  post_replacement: Type.Object({ ...replacement_fields, ...identity }),
};
/** 外部与预设输入 Schema，允许省略 `entry_id`。 */
const QUALITY_RULE_INPUT_SCHEMAS = {
  glossary: GLOSSARY_ENTRY_SCHEMA,
  text_preserve: TEXT_PRESERVE_ENTRY_SCHEMA,
  pre_replacement: TEXT_REPLACEMENT_ENTRY_SCHEMA,
  post_replacement: TEXT_REPLACEMENT_ENTRY_SCHEMA,
};
export type GlossaryEntry = Static<typeof GLOSSARY_ENTRY_SCHEMA>;
export type TextPreserveEntry = Static<typeof TEXT_PRESERVE_ENTRY_SCHEMA>;
export type TextReplacementEntry = Static<typeof TEXT_REPLACEMENT_ENTRY_SCHEMA>;
export type QualityRuleEntryByKind = {
  [Kind in keyof typeof QUALITY_RULE_ENTRY_SCHEMAS]: Static<
    (typeof QUALITY_RULE_ENTRY_SCHEMAS)[Kind]
  >;
};
export type QualityRuleGlossaryEntry = QualityRuleEntryByKind["glossary"];
export type QualityRuleTextPreserveEntry = QualityRuleEntryByKind["text_preserve"];
export type QualityRuleTextReplacementEntry = QualityRuleEntryByKind["pre_replacement"];
export type QualityRuleEntryInput = Static<
  (typeof QUALITY_RULE_INPUT_SCHEMAS)[keyof typeof QUALITY_RULE_INPUT_SCHEMAS]
>;

/** src 必填，其余业务字段在预设和历史读取边界补齐。 */
const replacement_defaults = { dst: "", regex: false, case_sensitive: false };
const QUALITY_RULE_DEFAULT_FIELDS = {
  glossary: { dst: "", info: "", case_sensitive: false },
  text_preserve: { info: "" },
  pre_replacement: replacement_defaults,
  post_replacement: replacement_defaults,
} satisfies {
  [Kind in keyof typeof QUALITY_RULE_BUSINESS_SCHEMAS]: Omit<
    Static<(typeof QUALITY_RULE_BUSINESS_SCHEMAS)[Kind]>,
    "src"
  >;
};

export type QualityRuleEntry = QualityRuleEntryByKind[QualityRuleKind];
/**
 * QualityRule 是质量规则槽位实体，统一计算数据库类型、预设目录和 meta key。
 */
export class QualityRule<K extends QualityRuleKind = QualityRuleKind> {
  public readonly kind: K; // 质量规则槽位类型

  /** 固定已经校验的规则类型，字段映射统一由领域对象提供。 */
  private constructor(kind: K) {
    this.kind = kind;
  }

  /**
   * 反序列化公开 kind 或 rule_type 字段，拒绝未知规则防止落库形成新分组
   */
  public static from_json<K extends QualityRuleKind>(payload: K): QualityRule<K>;
  public static from_json(payload: unknown): QualityRule;
  public static from_json(payload: unknown): QualityRule {
    if (is_quality_rule_kind(payload)) {
      return new QualityRule(payload);
    }
    const record = read_json_record(payload);
    const value = record["kind"] ?? record["rule_type"] ?? record["type"];
    if (is_quality_rule_kind(value)) {
      return new QualityRule(value);
    }
    throw new AppError("quality.unknown_rule_type", {
      diagnostic_context: { value },
    });
  }

  /**
   * 固定枚举所有质量规则槽位，项目数据读取和默认空态都从这里生成
   */
  public static all(): QualityRule[] {
    return QUALITY_RULE_KINDS.map((kind) => new QualityRule(kind));
  }

  /**
   * rules 表物理类型只从 QualityRule 计算
   */
  public get database_type(): QualityRuleDatabaseType {
    return QUALITY_RULE_MODEL[this.kind].database_type;
  }

  /**
   * 预设目录只从 QualityRule 计算，公开 API 不接收物理目录名
   */
  public get preset_directory(): QualityRulePresetDirectory {
    return QUALITY_RULE_MODEL[this.kind].preset_directory;
  }

  /**
   * text_preserve 没有独立启用开关，其它规则从这里读取 meta key
   */
  public get enabled_meta_key(): string | null {
    return QUALITY_RULE_MODEL[this.kind].enabled_meta_key;
  }

  /**
   * 只有 text_preserve 拥有 mode meta key
   */
  public get mode_meta_key(): string | null {
    return QUALITY_RULE_MODEL[this.kind].mode_meta_key;
  }

  /**
   * revision key 进入项目变更事件，必须和公开 kind 保持一一对应
   */
  public get revision_meta_key(): string {
    return QUALITY_RULE_MODEL[this.kind].revision_meta_key;
  }

  /**
   * 默认预设设置键由规则槽位唯一决定
   */
  public get default_preset_setting_key(): (typeof QUALITY_RULE_MODEL)[K]["default_preset_setting_key"] {
    return QUALITY_RULE_MODEL[this.kind].default_preset_setting_key;
  }

  /**
   * 质量规则预设固定为 json 文件
   */
  public get preset_extension(): ".json" {
    return QUALITY_RULE_MODEL[this.kind].preset_extension;
  }

  /**
   * 缺少 enabled meta 时由规则槽位决定默认启用态
   */
  public get default_enabled(): boolean {
    return QUALITY_RULE_MODEL[this.kind].default_enabled;
  }

  /**
   * 默认 mode 只用于质量规则空态和跨层输入缺字段归一
   */
  public get default_mode(): TextPreserveMode {
    return QUALITY_RULE_MODEL[this.kind].default_mode;
  }

  /**
   * 归一规则业务字段。项目身份由调用边界处理。
   */
  public normalize_entry(entry: unknown): QualityRuleEntryInput {
    const record = require_record(entry, "Quality rule entry must be an object.");
    const normalized: Record<string, unknown> = {};
    const defaults: JsonRecord = QUALITY_RULE_DEFAULT_FIELDS[this.kind];
    const schema = QUALITY_RULE_INPUT_SCHEMAS[this.kind];
    for (const field of Object.keys(schema.properties)) {
      const value = record[field] === undefined ? defaults[field] : record[field];
      if (value !== undefined) normalized[field] = typeof value === "string" ? value.trim() : value;
    }
    // 预设可省略项目身份，空身份沿用创建边界分配身份的语义。
    if (normalized["entry_id"] === "") delete normalized["entry_id"];
    if (!check_schema(schema, normalized)) {
      const error = Errors(schema, normalized)[0]!;
      const field =
        error.keyword === "required"
          ? error.params.requiredProperties[0]
          : error.instancePath.slice(1);
      const expected = Object.entries(schema.properties).find(([key]) => key === field)?.[1].type;
      throw new TypeError(
        error.keyword === "pattern"
          ? `Quality rule ${field} must not be empty.`
          : `Quality rule ${field} must be a ${expected}.`,
      );
    }
    return normalized;
  }

  /** 规则逐项归一。任一条目非法时整批失败。 */
  public normalize_entries(value: unknown): QualityRuleEntryInput[] {
    if (!Array.isArray(value)) throw new TypeError("Quality rule entries must be an array.");
    return value.map((entry) => this.normalize_entry(entry));
  }

  /**
   * 质量规则启用态缺字段时按槽位默认值归一，避免各运行时自行猜布尔值
   */
  public normalize_enabled(value: unknown): boolean {
    return read_json_boolean(value, this.default_enabled);
  }

  /**
   * 文本保护模式缺字段时按槽位默认值归一，其它规则固定为 off
   */
  public normalize_mode(value: unknown): TextPreserveMode {
    if (this.mode_meta_key === null) {
      return "off";
    }
    return normalize_text_preserve_mode(value, this.default_mode);
  }

  /**
   * 映射页面 meta key 到工程 meta key，保持规则类型命名唯一
   */
  public resolve_meta_key(key: string): string {
    if (key === "enabled") {
      if (this.enabled_meta_key === null) {
        throw new AppError("quality.unsupported_rule_meta", {
          diagnostic_context: { kind: this.kind, key },
        });
      }
      return this.enabled_meta_key;
    }
    if (key === "mode" && this.mode_meta_key !== null) {
      return this.mode_meta_key;
    }
    throw new AppError("quality.unsupported_rule_meta", {
      diagnostic_context: { kind: this.kind, key },
    });
  }

  /**
   * 归一页面 meta 值，兼容旧项目缺失字段
   */
  public normalize_meta_value(key: string, value: unknown): unknown {
    if (key === "enabled") {
      return read_json_boolean(value, false);
    }
    if (key === "mode" && this.mode_meta_key !== null) {
      return normalize_text_preserve_mode(value);
    }
    return value;
  }
}

/** 校验并收窄普通 JSON 对象，否则按调用方口径抛出 `TypeError`。 */
function require_record(value: unknown, message: string): JsonRecord {
  if (!is_json_record(value)) {
    throw new TypeError(message);
  }
  return value;
}
