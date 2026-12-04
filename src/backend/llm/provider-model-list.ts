import { read_json_record, type JsonRecord, type JsonValue } from "../../domain/json";
import {
  CHATGPT_BASE_URL,
  NO_KEY_REQUIRED,
  type ModelAuthMode,
  type ModelProtocol,
} from "../../domain/model";
import type { AvailableModel } from "../../shared/model-catalog";
import { create_provider_error, read_provider_response_error } from "../network/provider-error";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import * as AppErrors from "../../shared/error";
import { build_request_headers, validate_chatgpt_headers } from "./llm-request";

// 模型列表探测沿用浏览器 UA，减少部分服务商对 Node 默认 UA 的拒绝概率。
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
const MODEL_LIST_TIMEOUT_MS = 15_000; // 单次列表探测超时上限
const GOOGLE_MODEL_LIST_MAX_PAGES = 100; // 防止异常分页令牌导致死循环
const GOOGLE_MODEL_LIST_PAGE_SIZE = 1000; // Google REST 模型列表单页容量上限

/** 拉取远端模型列表仅需供应商连接配置，不依赖任何单模型参数。 */
export type ProviderModelListConnection = Readonly<{
  auth: ModelAuthMode;
  protocol: ModelProtocol;
  api_key: string;
  extra_headers: JsonRecord;
  extra_headers_custom_enable: boolean;
}>;

/** 按已解析的根地址查询远端列表；Vertex 与 ACP 候选由 ModelService 提供。 */
export async function list_available_models(
  connection: ProviderModelListConnection,
  base_url: string,
  auth?: Pick<ChatGPTAuthService, "bind" | "resolve">,
): Promise<AvailableModel[]> {
  try {
    const enabled_headers = connection.extra_headers_custom_enable ? connection.extra_headers : {};
    const headers = build_request_headers(BROWSER_USER_AGENT, enabled_headers);
    if (connection.auth === "chatgpt_oauth") {
      if (auth === undefined) throw new AppErrors.AppError("model.auth_required");
      const invalid = validate_chatgpt_headers(enabled_headers);
      if (invalid) throw create_provider_error(invalid.message, undefined, { retryable: false });
      const credential = await auth.resolve(auth.bind());
      const data = read_json_record(
        await fetch_json(
          `${CHATGPT_BASE_URL}/models`,
          {
            ...headers,
            authorization: `Bearer ${credential.apiKey}`,
          },
          { redirect: "error" },
        ),
      );
      // 仅保留服务端标记为 list 的可见模型，保持服务端排序与显示名。
      const entries = Array.isArray(data["models"]) ? data["models"] : [];
      return entries.flatMap((value) => {
        const item = read_json_record(value);
        return item["visibility"] === "list" && typeof item["slug"] === "string"
          ? [
              {
                id: item["slug"],
                name:
                  typeof item["display_name"] === "string" ? item["display_name"] : item["slug"],
              },
            ]
          : [];
      });
    }
    const key = connection.api_key.trim() || NO_KEY_REQUIRED;
    let models: string[];
    if (connection.protocol === "google-generative-ai") {
      models = await fetch_google_available_models(base_url, { "x-goog-api-key": key, ...headers });
    } else {
      // Anthropic 与 Mistral 需走 /v1/models；Anthropic 额外要求协议版本头与 x-api-key。
      const anthropic = connection.protocol === "anthropic-messages";
      const path =
        anthropic || connection.protocol === "mistral-conversations" ? "/v1/models" : "/models";
      const auth_headers: Record<string, string> = anthropic
        ? { "anthropic-version": "2023-06-01", "x-api-key": key, ...headers }
        : { authorization: `Bearer ${key}`, ...headers };
      models = read_response_model_ids(
        await fetch_json(base_url + path, auth_headers),
        "data",
        "id",
      );
    }
    return models.sort().map((id) => ({ id, name: id }));
  } catch (error) {
    // fetch_json 已完成公开状态收窄；重复包装会丢失这份安全诊断。
    if (AppErrors.is_app_error(error)) throw error;
    throw create_provider_error(error);
  }
}

/** Google 为每一页提供下一页令牌。 */
async function fetch_google_available_models(
  base_url: string,
  headers: Record<string, string>,
): Promise<string[]> {
  const models: string[] = [];
  const seen = new Set<string>();
  let page_token: string | undefined;
  do {
    const url = new URL(`${base_url}/models`);
    url.searchParams.set("pageSize", String(GOOGLE_MODEL_LIST_PAGE_SIZE));
    if (page_token !== undefined) {
      if (seen.has(page_token) || seen.size >= GOOGLE_MODEL_LIST_MAX_PAGES - 1)
        throw new Error("Invalid Google model list pagination");
      seen.add(page_token);
      url.searchParams.set("pageToken", page_token);
    }
    const data = await fetch_json(url.toString(), headers);
    models.push(...read_response_model_ids(data, "models", "name"));
    const next_page_token = read_json_record(data)["nextPageToken"];
    page_token =
      typeof next_page_token === "string" && next_page_token !== "" ? next_page_token : undefined;
  } while (page_token !== undefined);
  return models;
}

/** fetch 只负责 HTTP，并把非成功状态收窄为安全公开详情；列表字段解释留在调用点。 */
async function fetch_json(
  url: string,
  headers: Record<string, string>,
  options?: Pick<RequestInit, "redirect">,
): Promise<JsonValue> {
  const response = await fetch(url, {
    headers,
    method: "GET",
    signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    ...options,
  });
  if (!response.ok) {
    throw await read_provider_response_error(response);
  }
  return (await response.json()) as JsonValue;
}

/** 读取 HTTP 模型列表数组结构，坏项直接跳过。 */
function read_response_model_ids(data: JsonValue, array_key: string, id_key: string): string[] {
  const record = read_json_record(data);
  const items = record[array_key];
  if (!Array.isArray(items)) {
    return [];
  }
  return items
    .map((item) => read_json_record(item)[id_key])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
}
