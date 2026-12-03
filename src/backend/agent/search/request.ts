import { execute_search } from "../../model/search-request";
import { Check } from "typebox/value";
import type { JsonRecord } from "../../../domain/json";
import { normalize_model_selection } from "../../../domain/model";
import { normalize_search_models } from "../../../domain/search";
import { WORKSPACE_SEARCH_REQUEST_SCHEMA, type SearchPort, type SearchResponse } from "./schema";

/** 在脚本启动时固定供应商和凭据，密钥只留在宿主闭包内。 */
export function create_search_port(config: JsonRecord): SearchPort {
  const provider = normalize_model_selection(config["model_selection"]).agent_search;
  const model = normalize_search_models(config["search_models"]).find(
    (item) => item.id === provider,
  )!; // 归一化会补齐所有供应商。
  return (input, signal) => execute_search(model, input.query, signal);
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
