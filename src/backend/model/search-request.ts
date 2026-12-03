import type { JsonRecord } from "../../domain/json";
import {
  SEARCH_PROVIDERS,
  SEARCH_TIMEOUT_MS,
  has_configured_search_api_key,
  type SearchModelConfig,
  type SearchProviderId,
  type SearchResponse,
} from "../../domain/search";
const SEARCH_COUNT = 10;
const DEEPSEEK_QUERY_MAX_LENGTH = 128;
const SEARCH_SOURCES: Record<
  SearchProviderId,
  { url: string; body: (query: string) => JsonRecord }
> = {
  deepseek: {
    url: "https://api.deepseek.com/v1/tools/search",
    body: (query) => ({ query, count: SEARCH_COUNT, need_content: false }),
  },
  exa: {
    url: "https://api.exa.ai/search",
    body: (query) => ({
      query,
      numResults: SEARCH_COUNT,
      type: "auto",
      contents: { highlights: true },
    }),
  },
  tavily: {
    url: "https://api.tavily.com/search",
    body: (query) => ({ query, max_results: SEARCH_COUNT }),
  },
  firecrawl: {
    url: "https://api.firecrawl.dev/v2/search",
    body: (query) => ({ query, limit: SEARCH_COUNT, sources: [{ type: "web" }] }),
  },
  anysearch: {
    url: "https://api.anysearch.com/v1/search",
    body: (query) => ({ query, max_results: SEARCH_COUNT }),
  },
};

/** 连通性测试与工作区共用供应商协议，HTTP 错误也保留原始正文。 */
export async function execute_search(
  { id: provider, api_key: key }: SearchModelConfig,
  query: string,
  signal: AbortSignal,
): Promise<SearchResponse> {
  signal.throwIfAborted();
  if (!has_configured_search_api_key(key))
    throw new Error(
      `Search provider "${SEARCH_PROVIDERS[provider].name}" requires a configured API Key.`,
    );
  if (provider === "deepseek" && [...query].length > DEEPSEEK_QUERY_MAX_LENGTH)
    throw new Error(
      `DeepSeek search query must contain at most ${DEEPSEEK_QUERY_MAX_LENGTH} Unicode characters.`,
    );
  const { url, body } = SEARCH_SOURCES[provider];
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider === "exa") headers["x-api-key"] = key;
  else headers["Authorization"] = `Bearer ${key}`;
  // 时限同时覆盖响应头和正文；用户取消优先沿现有工作区生命周期传播。
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]);
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body(query)),
    signal: requestSignal,
    redirect: "error",
  });
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body: await response.text(),
  };
}
