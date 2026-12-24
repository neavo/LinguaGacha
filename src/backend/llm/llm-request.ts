import type { StreamOptions } from "@earendil-works/pi-ai";

import {
  DEFAULT_MODEL_THRESHOLD_CONFIG,
  NO_KEY_REQUIRED,
  normalize_model_speed_level,
  normalize_model_thinking_level,
  read_model_connection,
  type ModelAuthMode,
  type ModelProtocol,
  type ModelProviderId,
  type ModelSpeedLevel,
  type ModelThinkingLevel,
  type ProviderRule,
} from "../../domain/model";
import { create_provider_error } from "../network/provider-error";
import {
  read_json_integer,
  read_json_number,
  read_json_record,
  read_json_string,
  type JsonRecord,
  type JsonValue,
} from "../../domain/json";
import { DEFAULT_SETTING } from "../../domain/setting";
import { resolve_model_endpoint, type ResolvedModelEndpoint } from "../../domain/model-endpoint";

export const LLM_REQUEST_MAX_BYTES = 64_000_000; // 批量输入与最终媒体载荷共用的字节上限。

const VERCEL_GATEWAY_PROVIDER = "vercel-ai-gateway"; // Vercel 官方网关供应商标识
const VERCEL_GATEWAY_HOST = "ai-gateway.vercel.sh"; // Vercel 官方网关主机名

// ChatGPT OAuth 通道独占的保留请求头，不允许用户自定义覆盖。
const CHATGPT_RESERVED_HEADERS = new Set([
  "authorization",
  "host",
  "openai-organization",
  "openai-project",
  "chatgpt-account-id",
]);

/** 身份由任务或对话拥有，请求准备只读取本次冻结值。 */
export type ModelRequestIdentity = Readonly<{
  user_agent: string;
  session_id?: string | undefined;
}>;

/** 能力匹配和请求派发共用同一份连接，避免重复解析 Vertex 资源。 */
type RequestConnection = Readonly<{
  provider: ModelProviderId;
  provider_id_pi: string;
  auth: ModelAuthMode;
  protocol: ModelProtocol; // 用户选定的请求协议，与目录模板来源独立。
  api_key: string; // 账户访问凭据由认证服务持有。
  endpoint: ResolvedModelEndpoint;
  model_id: string; // 配置身份保留原始 ID，请求资源由 endpoint 拥有。
}>;

/** 单次翻译与 Agent 在连接基础上固定本轮请求参数。 */
export type ModelRequestSnapshot = RequestConnection &
  Readonly<{
    session_id?: string | undefined;
    headers: Readonly<Record<string, string>>;
    extra_body: Readonly<JsonRecord>;
    generation: Readonly<JsonRecord>;
    output_token_limit: number; // `<= 0` 表示单次输出上限自动。
    speed_level: ModelSpeedLevel; // 固定本轮请求档位，仅 Responses 消费。
    thinking_level: ModelThinkingLevel; // 配置写入口确认的产品思考等级。
  }>;

// Vertex 地址/模型资源解析失败对应的用户诊断提示。
const ENDPOINT_ERRORS = Object.freeze({
  vertex_path:
    "Invalid Vertex api_url. Use a host, version root, or projects/{project}/locations/{location}/publishers/google path.",
  vertex_model:
    "Invalid Vertex model_id. Enter a model ID or a complete Google publisher model resource.",
  vertex_scope:
    "Vertex api_url and model_id specify different projects or locations. Make both fields use the same scope.",
});

/** JSON 配置只在请求边界收窄，扩展字段仅在用户启用时生效。 */
export function read_model_request_snapshot(
  model: JsonValue,
  identity: ModelRequestIdentity,
  rule?: ProviderRule,
): ModelRequestSnapshot {
  const record = read_json_record(model);
  return build_model_request_snapshot(record, read_request_connection(record, rule), identity);
}

/** 设置允许暂存不完整的端点，实际请求必须在派发前拒绝。 */
export function read_request_connection(
  record: JsonRecord,
  rule?: ProviderRule,
): RequestConnection {
  const { api_url, ...connection } = read_model_connection(record, rule);
  const endpoint = resolve_model_endpoint(
    api_url,
    connection.protocol,
    connection.model_id,
    connection.auth,
  );
  if (endpoint.error !== null)
    throw create_provider_error(ENDPOINT_ERRORS[endpoint.error], undefined, { retryable: false });
  return { ...connection, provider_id_pi: rule?.provider_id_pi ?? "", endpoint };
}

/** 能力规则可指定默认 `User-Agent`，用户启用的扩展头仍有最终覆盖权。 */
export function build_model_request_snapshot(
  record: JsonRecord,
  connection: RequestConnection,
  identity: ModelRequestIdentity,
): ModelRequestSnapshot {
  const { protocol, api_key, auth } = connection;
  const request = read_json_record(record["request"]);
  const threshold = read_json_record(record["threshold"]);
  const thinking = read_json_record(record["thinking"]);
  const generation = read_json_record(record["generation"]);
  const headers = read_enabled_record(request, "extra_headers", "extra_headers_custom_enable");
  // Vertex 要求显式 Key，并拒绝 Pi 会转入 ADC 的标记。
  if (
    protocol === "google-vertex" &&
    (!api_key ||
      api_key === NO_KEY_REQUIRED ||
      api_key === "gcp-vertex-credentials" ||
      /^<[^>]+>$/u.test(api_key))
  )
    throw create_provider_error(
      "Vertex requires an API Key in api_key. ADC is not supported.",
      undefined,
      { retryable: false },
    );
  // ChatGPT OAuth 不允许自定义采样参数或覆盖保留认证头。
  if (auth === "siwc") {
    const invalid = validate_chatgpt_generation(generation) ?? validate_chatgpt_headers(headers);
    if (invalid) throw create_provider_error(invalid.message, undefined, { retryable: false });
  }
  return {
    ...connection,
    session_id: identity.session_id,
    headers: auth !== "agyacp" ? build_request_headers(identity.user_agent, headers) : {},
    extra_body:
      auth !== "agyacp"
        ? read_enabled_record(request, "extra_body", "extra_body_custom_enable")
        : {},
    generation,
    output_token_limit: read_json_integer(
      threshold["output_token_limit"],
      DEFAULT_MODEL_THRESHOLD_CONFIG.output_token_limit,
    ),
    speed_level: normalize_model_speed_level(protocol, request["speed_level"]),
    thinking_level: normalize_model_thinking_level(thinking["level"]),
  };
}

/** 请求头大小写不敏感覆盖；Google 对象展开要求保留 `User-Agent` 拼写。 */
function build_request_headers(
  default_user_agent: string,
  extra_headers: Readonly<JsonRecord>,
): Record<string, string> {
  const headers = Object.fromEntries(
    Object.entries(extra_headers).map(([key, value]) => [
      key.toLowerCase(),
      read_json_string(value),
    ]),
  );
  const user_agent = headers["user-agent"] ?? default_user_agent;
  delete headers["user-agent"];
  return {
    "User-Agent": user_agent,
    ...headers,
  };
}

/** 将设置中的秒数换算为毫秒，最短请求时限为一秒。 */
export function read_request_timeout_ms(config_snapshot: JsonValue): number {
  return Math.max(
    1_000,
    Math.trunc(
      read_json_number(
        read_json_record(config_snapshot)["request_timeout"],
        DEFAULT_SETTING.request_timeout,
      ) * 1_000,
    ),
  );
}

/** Pi 正式选项承担通用生成字段；Anthropic / Google 的 `top_p` 在载荷边界处理。 */
export function resolve_one_shot_generation_options(
  snapshot: ModelRequestSnapshot,
): Pick<StreamOptions, "temperature" | "maxTokens" | "samplingParams"> {
  const result: Pick<StreamOptions, "temperature" | "maxTokens" | "samplingParams"> = {};
  if (snapshot.auth !== "key") return result; // 仅 `key` 模式允许传递单次采样参数
  const temperature = read_custom_number(snapshot.generation, "temperature");
  // Anthropic 开启显式思考时协议禁止同时设置 temperature。
  if (
    temperature !== null &&
    (snapshot.protocol !== "anthropic-messages" ||
      snapshot.thinking_level === "OFF" ||
      snapshot.thinking_level === "DEFAULT")
  ) {
    result.temperature = temperature;
  }
  const max_tokens = resolve_max_tokens_for_request(snapshot);
  if (max_tokens !== null) result.maxTokens = max_tokens;
  const top_p = read_custom_number(snapshot.generation, "top_p");
  if (
    top_p !== null &&
    (snapshot.protocol === "openai-completions" || snapshot.protocol === "openai-responses")
  ) {
    result.samplingParams = { top_p };
  }
  return result;
}

/** 只有显式启用的数值才进入请求，避免 UI 默认值改变供应商默认行为。 */
export function read_custom_number(generation: Readonly<JsonRecord>, key: string): number | null {
  if (generation[`${key}_custom_enable`] !== true) return null;
  const value = Number(generation[key]);
  return Number.isFinite(value) ? value : null;
}

/** 自动上限由调用协议决定；此处只读取用户的显式单次限制。 */
export function resolve_max_tokens_for_request(snapshot: ModelRequestSnapshot): number | null {
  return snapshot.output_token_limit <= 0 ? null : snapshot.output_token_limit;
}

/** 关闭扩展开关时丢弃已保存内容，避免默认配置进入请求。 */
function read_enabled_record(
  record: JsonRecord,
  value_key: string,
  enabled_key: string,
): JsonRecord {
  return record[enabled_key] === true ? read_json_record(record[value_key]) : {};
}

/** 自定义供应商也能直连官方网关，代理地址则依赖供应商标识。 */
export function requires_jpeg_request_images(
  model: Readonly<{ provider: string; baseUrl: string }>,
): boolean {
  return (
    model.provider === VERCEL_GATEWAY_PROVIDER ||
    URL.parse(model.baseUrl)?.hostname === VERCEL_GATEWAY_HOST
  );
}

/** ChatGPT OAuth 供应商独占认证头，不允许用户通过自定义请求头覆盖。 */
export function validate_chatgpt_headers(
  headers: Readonly<JsonRecord>,
): { field: string; message: string } | undefined {
  for (const key of Object.keys(headers)) {
    if (CHATGPT_RESERVED_HEADERS.has(key.toLowerCase()))
      return { field: key, message: `Reserved header: ${key}` };
  }
  return undefined;
}

/** ChatGPT OAuth 模型不支持自定义采样参数。 */
function validate_chatgpt_generation(
  generation: Readonly<JsonRecord>,
): { field: string; message: string } | undefined {
  for (const field of ["temperature", "top_p"])
    if (generation[`${field}_custom_enable`] === true)
      return { field, message: `Unsupported field: ${field}` };
  return undefined;
}
