import { execute_search } from "../../model/search-request";
import { Check } from "typebox/value";
import type { JsonRecord } from "../../../domain/json";
import { normalize_model_selection } from "../../../domain/model";
import {
  normalize_search_models,
  resolve_active_search_model,
  type SearchModelConfig,
} from "../../../domain/search";
import { WORKSPACE_SEARCH_REQUEST_SCHEMA, type SearchPort, type SearchResponse } from "./schema";

/** 按当前设置解析唯一生效的搜索供应商，未设置或未配置有效密钥时返回 null。 */
export function resolve_agent_search_model(config: JsonRecord): SearchModelConfig | null {
  return resolve_active_search_model(
    normalize_model_selection(config["model_selection"]).agent_search,
    normalize_search_models(config["search_models"]),
  );
}

/** 在脚本启动时固定供应商和凭据，密钥只留在宿主闭包内；未配置时返回 undefined。 */
export function create_search_port(config: JsonRecord): SearchPort | undefined {
  const model = resolve_agent_search_model(config);
  return model === null ? undefined : (input, signal) => execute_search(model, input.query, signal);
}

/** 宿主校验跨进程参数，再交给本次执行固定的搜索端口。 */
export async function execute_search_request(
  request: unknown,
  signal: AbortSignal,
  search: SearchPort | undefined,
): Promise<SearchResponse> {
  signal.throwIfAborted();
  if (!Check(WORKSPACE_SEARCH_REQUEST_SCHEMA, request))
    throw new Error("Invalid workspace search request.");
  if (!search) throw new Error("Workspace search unavailable.");
  return search(request, signal);
}
