import { get_model_access } from "../../domain/model";
import type { Api, Model as PiModel } from "@earendil-works/pi-ai";
import { is_json_record, read_json_record } from "../../domain/json";
import type {
  EffectiveModelRequest,
  ModelSpeedLevel,
  ModelApiFormat,
  ModelThinkingLevel,
} from "../../domain/model";
import { MISTRAL_API_BASE_URL } from "../../domain/model-endpoint";
import { AppError } from "../../shared/error";
import { apply_chatgpt_payload } from "./chatgpt-request";
import { resolve_product_thinking_level } from "./model-capability";
import type { ModelRequestPolicy } from "./llm-overrides";
import {
  read_custom_number,
  resolve_max_tokens_for_request,
  type ModelRequestSnapshot,
} from "./llm-request";

/** 产品速度值与 Responses 服务档位的唯一映射。 */
const RESPONSE_SERVICE_TIERS = {
  STANDARD: "default",
  FAST: "priority",
  ULTRAFAST: "ultrafast",
} as const satisfies Record<Exclude<ModelSpeedLevel, "DEFAULT">, string>;

type PiCompat = PiModel<Api>["compat"];

/** 具名参数区分 SDK 兼容字段、产品请求策略与单次请求设置。 */
type RequestOverrideOptions = Readonly<{
  compat?: PiCompat;
  request?: ModelRequestPolicy | undefined;
  one_shot_signal?: AbortSignal; // 存在时应用单次生成设置，缺省沿用 Agent SDK 设置。
}>;

/** 清理自动思考控制后合并生成设置和用户扩展；`one_shot_signal` 标识单次请求。 */
export function apply_request_overrides(
  snapshot: ModelRequestSnapshot,
  payload: unknown,
  { compat, request, one_shot_signal }: RequestOverrideOptions = {},
): Record<string, unknown> {
  const record = { ...read_pi_record(payload, snapshot.api_format) };
  if (snapshot.endpoint.api === "mistral-conversations")
    return apply_mistral_chat_extensions(record, snapshot, one_shot_signal !== undefined);
  if (snapshot.thinking_level === "DEFAULT")
    remove_thinking_controls(record, snapshot.api_format, compat);
  const top_p =
    one_shot_signal === undefined ? null : read_custom_number(snapshot.generation, "top_p");
  if (snapshot.api_format === "Google") {
    const config = { ...read_pi_record(record["config"], "Google", "config") };
    if (one_shot_signal !== undefined) {
      if (top_p !== null) config["topP"] = top_p;
      const max_tokens = resolve_max_tokens_for_request(snapshot);
      if (max_tokens === null) delete config["maxOutputTokens"];
      else config["maxOutputTokens"] = max_tokens;
      config["safetySettings"] = [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
      ];
    }
    return {
      ...record,
      config: {
        ...apply_google_extensions(config, snapshot),
        ...(one_shot_signal === undefined ? {} : { abortSignal: one_shot_signal }),
      },
    };
  }
  if (snapshot.api_format === "Anthropic") {
    if (top_p !== null && !is_anthropic_thinking_enabled(record["thinking"]))
      record["top_p"] = top_p;
    return apply_anthropic_extensions(record, snapshot);
  }
  if (snapshot.api_format === "OpenAIResponses") {
    const mistral = snapshot.endpoint.base_url === MISTRAL_API_BASE_URL;
    if (mistral || request?.supports_reasoning_summary === false)
      remove_nested_fields(record, "reasoning", ["summary"]);
    if (mistral) delete record["include"]; // Mistral 回传明文 reasoning item，按原样随历史发送。
    // 应用档位先覆盖 SDK 自动值，用户自定义请求体仍拥有最终覆盖权。
    if (snapshot.speed_level === "DEFAULT") delete record["service_tier"];
    else record["service_tier"] = RESPONSE_SERVICE_TIERS[snapshot.speed_level];
    const input = record["input"];
    if (!Array.isArray(input)) throw invalid_pi_payload("OpenAIResponses", "input");
    // 产品 Responses 指令固定使用 `developer`，补偿 Pi 仍将角色绑定 `reasoning` 的行为。
    // https://github.com/earendil-works/pi/issues/7445：上游满足该契约后才可删除。
    record["input"] = input.map((item) =>
      is_json_record(item) && item["role"] === "system" ? { ...item, role: "developer" } : item,
    );
  }
  return get_model_access(snapshot) === "chatgpt"
    ? apply_chatgpt_payload(record, snapshot.extra_body)
    : { ...record, ...snapshot.extra_body };
}

/** 只发布最终载荷里与模型身份及思考控制相关的展示事实。 */
export function describe_effective_model_request(
  original: unknown,
  payload: Record<string, unknown>,
  model: PiModel<Api>,
  format: ModelApiFormat,
  selected_level: ModelThinkingLevel,
): EffectiveModelRequest {
  const model_id = typeof payload["model"] === "string" ? payload["model"] : model.id;
  const { effort, enabled, budget } = read_thinking_controls(payload, format, model.compat);
  if (enabled === false || budget === 0) return { model_id, thinking_level: "OFF" };
  if (
    effort === "THINKING_LEVEL_UNSPECIFIED" ||
    budget === -1 ||
    (effort === undefined && enabled === undefined && budget === undefined)
  )
    return { model_id, thinking_level: "DEFAULT" };

  const explicit =
    typeof effort === "string"
      ? resolve_product_thinking_level(effort, model.thinkingLevelMap)
      : undefined;
  if (budget === undefined && explicit !== undefined) return { model_id, thinking_level: explicit };

  // 只有 SDK 生成的预算可以用所选档位解释，用户覆写的预算没有通用档位。
  const sdk = read_thinking_controls(read_json_record(original), format, model.compat);
  if (budget !== undefined && budget !== sdk.budget) return { model_id, thinking_level: "CUSTOM" };
  const unchanged = effort === sdk.effort && enabled === sdk.enabled && budget === sdk.budget;
  const thinking_level =
    explicit ?? (unchanged && selected_level !== "DEFAULT" ? selected_level : "CUSTOM");
  return { model_id, thinking_level };
}

/** 从供应商载荷读取可见的档位、开关与预算。 */
function read_thinking_controls(
  payload: Record<string, unknown>,
  format: ModelApiFormat,
  compat: PiCompat,
): { effort: unknown; enabled: unknown; budget: unknown } {
  if (format === "Google") {
    const thinking = read_json_record(read_json_record(payload["config"])["thinkingConfig"]);
    return {
      effort: thinking["thinkingLevel"],
      enabled: undefined,
      budget: thinking["thinkingBudget"],
    };
  }
  const thinking_value = payload["thinking"];
  const thinking = read_json_record(thinking_value);
  const reasoning = read_json_record(payload["reasoning"]);
  const output = read_json_record(payload["output_config"]);
  const thinking_type = thinking["type"];
  const prompt_mode = payload["prompt_mode"] ?? payload["promptMode"];
  let effort: unknown =
    reasoning["effort"] ??
    payload["reasoning_effort"] ??
    payload["reasoningEffort"] ??
    output["effort"] ??
    (typeof thinking_value === "string" ? thinking_value : undefined);
  let enabled: unknown =
    payload["enable_thinking"] ??
    reasoning["enabled"] ??
    (thinking_type === undefined ? undefined : thinking_type !== "disabled") ??
    (typeof thinking_value === "boolean" ? thinking_value : undefined) ??
    (typeof payload["reasoning"] === "boolean" ? payload["reasoning"] : undefined) ??
    (prompt_mode === "reasoning" ? true : undefined);
  const budget_field =
    compat && "thinkingTokenBudgetField" in compat ? compat.thinkingTokenBudgetField : undefined;
  let budget: unknown =
    thinking["budget_tokens"] ??
    reasoning["max_tokens"] ??
    (budget_field === undefined ? undefined : payload[budget_field]) ??
    payload["thinking_token_budget"] ??
    payload["thinking_budget"] ??
    payload["thinking_budget_tokens"];

  for (const [field, template] of [
    [
      "chat_template_kwargs",
      compat && "chatTemplateKwargs" in compat ? compat.chatTemplateKwargs : undefined,
    ],
    [
      "chat_template_args",
      compat && "chatTemplateArgs" in compat ? compat.chatTemplateArgs : undefined,
    ],
  ] as const) {
    const values = read_json_record(payload[field]);
    enabled ??= values["enable_thinking"];
    for (const [key, value] of Object.entries(template ?? {})) {
      const variable = read_json_record(value)["$var"];
      if (variable === "thinking.effort") effort ??= values[key];
      if (variable === "thinking.enabled") enabled ??= values[key];
      if (variable === "thinking.budget") budget ??= values[key];
    }
  }
  return { effort, enabled, budget };
}

/** Pi 的 Mistral onPayload 在转换线上字段之前执行，先去掉会覆盖用户显式字段的 SDK 别名。 */
function apply_mistral_chat_extensions(
  record: Record<string, unknown>,
  snapshot: ModelRequestSnapshot,
  one_shot: boolean,
): Record<string, unknown> {
  if (snapshot.thinking_level === "DEFAULT") {
    delete record["reasoningEffort"];
    delete record["promptMode"];
  }
  if (one_shot) {
    const max_tokens = resolve_max_tokens_for_request(snapshot);
    if (max_tokens === null) delete record["maxTokens"];
    else record["maxTokens"] = max_tokens;
    const top_p = read_custom_number(snapshot.generation, "top_p");
    if (top_p !== null) record["top_p"] = top_p;
  }
  for (const wire_key of Object.keys(snapshot.extra_body)) {
    const sdk_key = wire_key.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());
    delete record[sdk_key];
  }
  return { ...record, ...snapshot.extra_body };
}

/** 清理 SDK 自动生成的思考控制，用户扩展随后合并。 */
function remove_thinking_controls(
  record: Record<string, unknown>,
  format: ModelApiFormat,
  compat: PiCompat,
): void {
  if (format === "Google") {
    const config = { ...read_pi_record(record["config"], format, "config") };
    delete config["thinkingConfig"];
    record["config"] = config;
    return;
  }
  if (format === "Anthropic") {
    delete record["thinking"];
    remove_nested_fields(record, "output_config", ["effort"]);
    return;
  }
  for (const key of ["reasoning", "reasoning_effort", "thinking", "enable_thinking"])
    delete record[key];
  if (format === "OpenAIResponses") return;
  const budget_field =
    compat && "thinkingTokenBudgetField" in compat ? compat.thinkingTokenBudgetField : undefined;
  delete record[budget_field ?? "thinking_token_budget"];
  const kwargs = compat && "chatTemplateKwargs" in compat ? compat.chatTemplateKwargs : undefined;
  const args = compat && "chatTemplateArgs" in compat ? compat.chatTemplateArgs : undefined;
  for (const [field, template] of [
    ["chat_template_kwargs", kwargs],
    ["chat_template_args", args],
  ] as const) {
    const keys = ["enable_thinking", "preserve_thinking"];
    for (const [key, value] of Object.entries(template ?? {})) {
      // Pi 的对象模板值表示思考变量；标量值承载普通配置。
      if (is_json_record(value)) keys.push(key);
    }
    remove_nested_fields(record, field, keys);
  }
}

/** 复制嵌套对象后清理指定字段，保留 SDK 原始载荷及其余输出选项。 */
function remove_nested_fields(
  record: Record<string, unknown>,
  field: string,
  keys: readonly string[],
): void {
  if (!is_json_record(record[field])) return;
  const value = { ...record[field] };
  for (const key of keys) delete value[key];
  if (Object.keys(value).length === 0) delete record[field];
  else record[field] = value;
}

/** Pi 生成的思考设置具有结构化配置的优先级，扩展可补充其余字段。 */
function apply_google_extensions(
  config: Record<string, unknown>,
  snapshot: ModelRequestSnapshot,
): Record<string, unknown> {
  const result = { ...config, ...snapshot.extra_body };
  if (config["thinkingConfig"] !== undefined) result["thinkingConfig"] = config["thinkingConfig"];
  return result;
}

/** 思考与 effort 由结构化配置拥有，扩展只补其余输出设置。 */
function apply_anthropic_extensions(
  payload: Record<string, unknown>,
  snapshot: ModelRequestSnapshot,
): Record<string, unknown> {
  const result = { ...payload, ...snapshot.extra_body };
  const native_thinking = payload["thinking"];
  if (native_thinking !== undefined) {
    result["thinking"] = native_thinking;
    const output_config = is_json_record(result["output_config"])
      ? { ...result["output_config"] }
      : {};
    delete output_config["effort"];
    if (is_json_record(payload["output_config"]))
      Object.assign(output_config, payload["output_config"]);
    if (Object.keys(output_config).length === 0) delete result["output_config"];
    else result["output_config"] = output_config;
  }
  if (is_anthropic_thinking_enabled(native_thinking)) {
    delete result["temperature"];
    delete result["top_p"];
  }
  return result;
}

/** Pi 用 `disabled` 表示关闭，其余思考对象采用开启规则。 */
function is_anthropic_thinking_enabled(value: unknown): boolean {
  return is_json_record(value) && value["type"] !== "disabled";
}

/** `onPayload` 是唯一 SDK 载荷边界，结构失配保留协议与字段诊断。 */
function read_pi_record(
  value: unknown,
  api_format: ModelApiFormat,
  field?: string,
): Record<string, unknown> {
  if (!is_json_record(value)) throw invalid_pi_payload(api_format, field);
  return value;
}

/** 把 SDK 载荷失配归为内部契约错误，并保留字段定位。 */
function invalid_pi_payload(api_format: ModelApiFormat, field?: string): AppError {
  return new AppError("runtime.internal_invariant", {
    diagnostic_context: {
      reason: "invalid_model_request_payload",
      api_format,
      ...(field === undefined ? {} : { field }),
    },
  });
}
