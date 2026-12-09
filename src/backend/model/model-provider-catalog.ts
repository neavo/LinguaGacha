import { is_search_provider_id, type SearchProviderId } from "../../domain/search";
import path from "node:path";
import { Type } from "typebox";
import { check_schema } from "../../domain/check-schema";
import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  MODEL_AUTH_MODES,
  MODEL_GROUPS,
  MODEL_PROTOCOLS,
  MODEL_THINKING_LEVELS,
  is_model_protocol,
  type ProviderCatalogEntry,
} from "../../domain/model";
import type {
  ModelCapabilityOverrideRule,
  ModelProviderCatalogReader,
} from "../llm/model-capability";
import { valid_thinking_level_map, valid_compat } from "../llm/pi-model-index";
import type { LogManager } from "../log/log-manager";
import { default_native_fs as fs } from "../../native/native-fs";
import { AppError } from "../../shared/error";

const OVERRIDES_FILE = "overrides.json"; // 模型能力覆写规则文件名
const strict = { additionalProperties: false }; // 禁止模板或规则中出现未声明的未知键
const text = Type.String({ pattern: "\\S" }); // 非空可见字符串
const auth_mode = Type.Union(MODEL_AUTH_MODES.map((value) => Type.Literal(value))); // 受支持的认证模式联合类型
const protocol = Type.Union(MODEL_PROTOCOLS.map((value) => Type.Literal(value))); // 受支持的传输协议联合类型
const positive = Type.Integer({ minimum: 1 }); // 正整数容量下限
const threshold = Type.Integer({ minimum: 0 }); // 非负整数阈值下限
const provider_id = Type.String({ pattern: "^[a-z0-9][a-z0-9-]*$" }); // 小写字母数字短横线供应商 ID
// 内置供应商模板 JSON 校验契约。
const provider_schema = Type.Object(
  {
    provider_id,
    provider_id_pi: Type.Union([Type.Literal(""), text]),
    name: text,
    name_zh: Type.String(),
    order: Type.Number(),
    group: Type.Union(MODEL_GROUPS.map((value) => Type.Literal(value))),
    auth: auth_mode,

    protocol: protocol,
    urls: Type.Record(Type.String(), Type.String()),

    api_key: Type.String(),
    model_id: Type.String(),
    thinking: Type.Object(
      { level: Type.Union(MODEL_THINKING_LEVELS.map((value) => Type.Literal(value))) },
      strict,
    ),
    threshold: Type.Object(
      {
        input_token_limit: threshold,
        output_token_limit: threshold,
        concurrency_limit: threshold,
        rpm_limit: threshold,
      },
      strict,
    ),
  },
  strict,
);

// 模型能力覆盖规则契约；minProperties: 2 保证除 match 外至少包含一项覆写字段。
const override_schema = Type.Object(
  {
    match: Type.Object(
      {
        provider: Type.Optional(text),
        protocol: Type.Optional(protocol),
        host: Type.Optional(text),
        model: Type.Optional(Type.Union([text, Type.Array(text, { minItems: 1 })])),
      },
      { ...strict, minProperties: 1 },
    ),
    reasoning: Type.Optional(Type.Boolean()),
    context_window: Type.Optional(positive),
    max_tokens: Type.Optional(positive),
    compat: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    thinking_level_map: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    request: Type.Optional(
      Type.Object(
        {
          responses_audio_format: Type.Optional(
            Type.Union([Type.Literal("data_uri"), Type.Literal("audio_url")]),
          ),
          supports_reasoning_summary: Type.Optional(Type.Literal(false)),
          user_agent: Type.Optional(text),
          default_body: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        },
        strict,
      ),
    ),
  },
  { ...strict, minProperties: 2 },
);

/** 目录条目与规则由所有请求共享，嵌套配置也须保持只读。 */
function freeze_tree<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze_tree(child);
    Object.freeze(value);
  }
  return value;
}

/** 启动时冻结磁盘资源，后续配置写入与请求共享同一份目录。 */
export class ModelProviderCatalog implements ModelProviderCatalogReader {
  private readonly entries: readonly ProviderCatalogEntry[]; // 按 order 排序后的全部内置供应商模板
  private readonly by_id: ReadonlyMap<string, ProviderCatalogEntry>; // provider_id -> 模板索引
  private readonly search_icons = new Map<SearchProviderId, ProviderCatalogEntry["icon"]>(); // 搜索供应商图标缓存
  private readonly custom: ProviderCatalogEntry; // 兜底自定义模板（必须存在且属于 llm_user）
  public readonly overrides: readonly ModelCapabilityOverrideRule[]; // 按文件顺序生效的能力覆写规则

  /** 文件名排序决定重复身份的取舍，展示顺序由配置决定。 */
  constructor(directory: string, log?: Pick<LogManager, "warning">) {
    const names = new Set(fs.read_dir_names(directory));
    const by_id = new Map<string, ProviderCatalogEntry>();
    for (const name of [...names].sort()) {
      if (!name.endsWith(".json") || name === OVERRIDES_FILE) continue;
      try {
        const data: unknown = JSON.parse(fs.read_text_file(path.join(directory, name)));
        // 校验模板结构、防重复 provider_id，并确认 urls 覆盖默认协议且键合法。
        if (!check_schema(provider_schema, data)) {
          throw new Error("Provider schema validation failed");
        }
        if (by_id.has(data.provider_id)) {
          throw new Error(`Duplicate provider_id: ${data.provider_id}`);
        }
        // 所有模板均须显式声明非空占位密钥与非空协议默认地址。
        if (!data.api_key.trim()) {
          throw new Error(`Invalid api_key for provider: ${data.provider_id}`);
        }
        if (
          !Object.hasOwn(data.urls, data.protocol) ||
          !Object.keys(data.urls).every(is_model_protocol) ||
          Object.values(data.urls).some((url) => !url.trim())
        ) {
          throw new Error(`Invalid protocol urls declaration: ${data.provider_id}`);
        }
        // 裁剪文本字段并按同目录同名 SVG 绑定供应商图标。
        const entry: ProviderCatalogEntry = {
          ...data,
          urls: Object.fromEntries(
            Object.entries(data.urls).map(([key, url]) => [key, url.trim()]),
          ),
          api_key: data.api_key.trim(),
          provider_id_pi: data.provider_id_pi.trim(),
          name: data.name.trim(),
          name_zh: data.name_zh.trim(),
          icon: names.has(data.provider_id + ".svg")
            ? read_icon(path.join(directory, data.provider_id + ".svg"), log)
            : null,
        };
        by_id.set(entry.provider_id, entry);
      } catch (error) {
        log?.warning("跳过无效的供应商配置。", { context: { name }, error });
      }
    }
    // 同步绑定搜索供应商图标（与 LLM 同名时直接复用），并对无配置的孤儿图标记告警。
    for (const name of names) {
      if (!name.endsWith(".svg")) continue;
      const id = path.basename(name, ".svg");
      if (is_search_provider_id(id)) {
        const entry = by_id.get(id);
        this.search_icons.set(
          id,
          entry ? entry.icon : freeze_tree(read_icon(path.join(directory, name), log)),
        );
      } else if (!by_id.has(id)) log?.warning("供应商图标缺少配置文件。", { context: { name } });
    }
    this.entries = freeze_tree(
      [...by_id.values()].sort(
        (a, b) => a.order - b.order || (a.provider_id < b.provider_id ? -1 : 1),
      ),
    );
    this.by_id = by_id;
    // custom 模板作为未知/移除模板的兜底出口，必须存在且归属 llm_user。
    const custom = this.get(DEFAULT_CUSTOM_PROVIDER_ID);
    if (custom?.group !== "llm_user")
      throw new AppError("runtime.internal_invariant", {
        public_details: { provider: DEFAULT_CUSTOM_PROVIDER_ID },
      });
    this.custom = custom;
    this.overrides = names.has(OVERRIDES_FILE)
      ? read_overrides(path.join(directory, OVERRIDES_FILE), log)
      : Object.freeze([]);
  }

  /** 搜索与 LLM 可共用同一图标，无素材时由界面显示通用图标。 */
  public get_search_icon(id: SearchProviderId) {
    return this.search_icons.get(id) ?? null;
  }

  /** 设置页按展示顺序读取完整目录。 */
  public list() {
    return this.entries;
  }

  /** 新增供应商时必须命中已登记的供应商模板。 */
  public get(id: unknown) {
    return typeof id === "string" ? this.by_id.get(id) : undefined;
  }

  /** 已保存的供应商模板被移除后，旧供应商仍可作为自定义连接使用。 */
  public resolve(id: unknown) {
    return this.get(id) ?? this.custom;
  }
}

/** 图标损坏时保留供应商，模型页使用通用图标。 */
function read_icon(file: string, log?: Pick<LogManager, "warning">): ProviderCatalogEntry["icon"] {
  try {
    const svg = fs.read_text_file(file);
    if (!/^\s*(?:<\?xml[^>]*>\s*)?<svg(?=[\s/>])/u.test(svg) || !/(?:<\/svg>|\/>)\s*$/u.test(svg))
      throw new Error("Invalid SVG");
    return {
      data_url: "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64"),
      monochrome: svg.includes("currentColor"),
    };
  } catch (error) {
    log?.warning("无法加载供应商图标。", { context: { file }, error });
    return null;
  }
}

/** 按文件顺序保留有效规则，单条错误不影响其它覆盖。 */
function read_overrides(
  file: string,
  log?: Pick<LogManager, "warning">,
): readonly ModelCapabilityOverrideRule[] {
  const overrides: ModelCapabilityOverrideRule[] = [];
  try {
    const rules: unknown = JSON.parse(fs.read_text_file(file));
    if (!Array.isArray(rules)) throw new Error("Expected an array of overrides");
    for (const [index, rule] of rules.entries()) {
      if (
        check_schema(override_schema, rule) &&
        (rule.thinking_level_map === undefined ||
          valid_thinking_level_map(rule.thinking_level_map)) &&
        (rule.compat === undefined ||
          !rule.match.protocol ||
          valid_compat(rule.match.protocol, rule.compat, true))
      )
        overrides.push(rule as ModelCapabilityOverrideRule);
      else log?.warning("跳过无效的模型能力覆盖规则。", { context: { index } });
    }
  } catch (error) {
    log?.warning("无法读取模型能力覆盖规则。", { error });
  }
  return freeze_tree(overrides);
}
