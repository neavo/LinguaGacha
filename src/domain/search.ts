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
const SEARCH_PROVIDER_IDS = Object.keys(SEARCH_PROVIDERS) as SearchProviderId[];
export const DEFAULT_SEARCH_PROVIDER_ID = "deepseek";
export type SearchModelConfig = { id: SearchProviderId; api_key: string };

export function is_search_provider_id(value: unknown): value is SearchProviderId {
  return typeof value === "string" && Object.hasOwn(SEARCH_PROVIDERS, value);
}
/** 单行输入框与配置写入口共用密钥格式。 */
export function valid_search_key(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/u.test(value);
}
export function has_configured_search_api_key(key: string): boolean {
  return valid_search_key(key) && key.trim() !== NO_KEY_REQUIRED;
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

export const SEARCH_TIMEOUT_MS = 15_000; // 搜索请求与模型说明共用时限。
export type SearchResponse = Readonly<{
  status: number;
  contentType: string;
  body: string;
}>;
