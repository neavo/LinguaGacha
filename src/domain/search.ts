import { is_json_record } from "./json";
import { NO_KEY_REQUIRED } from "./model-provider";

/** 目录顺序同时是首次使用和补齐新增供应商的顺序。 */
export const SEARCH_PROVIDERS = {
  deepseek: { name: "DeepSeek", docs_url: "https://api-docs.deepseek.com" },
  exa: { name: "Exa", docs_url: "https://docs.exa.ai" },
  tavily: { name: "Tavily", docs_url: "https://docs.tavily.com" },
  firecrawl: { name: "Firecrawl", docs_url: "https://docs.firecrawl.dev" },
  anysearch: { name: "AnySearch", docs_url: "https://anysearch.com/docs" },
} as const;
export type SearchProviderId = keyof typeof SEARCH_PROVIDERS;
const SEARCH_PROVIDER_IDS = Object.keys(SEARCH_PROVIDERS) as SearchProviderId[]; // 固定顺序列表，供缺项补齐复用
export type SearchModelConfig = { id: SearchProviderId; api_key: string }; // 单个搜索供应商的持久化配置

/** 判断输入是否为受支持的内置搜索供应商 ID。 */
export function is_search_provider_id(value: unknown): value is SearchProviderId {
  return typeof value === "string" && Object.hasOwn(SEARCH_PROVIDERS, value);
}

/** 单行输入框与配置写入口共用密钥格式。 */
export function valid_search_key(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/u.test(value);
}

/** 判断搜索密钥是否已填写且非默认占位符。 */
export function has_configured_search_api_key(key: string): boolean {
  return valid_search_key(key) && key.trim() !== NO_KEY_REQUIRED;
}

/** 解析当前可用的搜索供应商；未设置或密钥仍为占位符时返回 null。 */
export function resolve_active_search_model(
  agent_search: SearchProviderId | null,
  search_models: readonly SearchModelConfig[],
): SearchModelConfig | null {
  if (agent_search === null) return null;
  const model = search_models.find((item) => item.id === agent_search);
  return model && has_configured_search_api_key(model.api_key) ? model : null;
}

/** 保留首次出现的供应商及顺序，按目录顺序补齐缺项。 */
export function normalize_search_models(value: unknown): SearchModelConfig[] {
  const keys = new Map<SearchProviderId, string>();
  for (const item of Array.isArray(value) ? value : []) {
    if (!is_json_record(item)) continue;
    const { id, api_key } = item;
    if (is_search_provider_id(id) && !keys.has(id))
      keys.set(id, valid_search_key(api_key) ? api_key.trim() : NO_KEY_REQUIRED);
  }
  for (const id of SEARCH_PROVIDER_IDS) if (!keys.has(id)) keys.set(id, NO_KEY_REQUIRED);
  return Array.from(keys, ([id, api_key]) => ({ id, api_key }));
}

export const SEARCH_TIMEOUT_MS = 15_000; // 搜索请求与连通性测试共用时限。
export type SearchResponse = Readonly<{
  status: number;
  contentType: string;
  body: string;
}>;
