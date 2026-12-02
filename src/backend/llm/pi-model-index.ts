import type { Api, Model as PiModel } from "@earendil-works/pi-ai";

/** Pi 目录原厂供应商集合；与精选第三方共同决定加载范围，并在跨供应商解析思考能力时优先。 */
export const FIRST_PARTY_PI_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "deepseek",
  "xai",
  "mistral",
  "meta",
  "xiaomi",
  "zai",
  "moonshotai-cn",
  "minimax-cn",
  "ant-ling",
  "qwen-token-plan",
]);

/** Pi 目录精选第三方供应商集合，补充原厂目录未覆盖的常见商业与开源模型。 */
const THIRD_PARTY_PI_PROVIDERS: ReadonlySet<string> = new Set([
  "openrouter",
  "opencode",
  "opencode-go",
]);

/** 仅纳入高质量原厂与精选第三方目录，避免劣质聚合商污染能力解析与启动更新。 */
export function is_curated_pi_provider(provider: string): boolean {
  return FIRST_PARTY_PI_PROVIDERS.has(provider) || THIRD_PARTY_PI_PROVIDERS.has(provider);
}

/** 目录只提供能力事实，请求身份和价格由各自消费方决定。 */
export type PiCatalogModel = Readonly<
  Pick<
    PiModel<Api>,
    | "id"
    | "provider"
    | "api"
    | "reasoning"
    | "contextWindow"
    | "maxTokens"
    | "thinkingLevelMap"
    | "compat"
  > & { name?: string; input?: readonly ("text" | "image")[] }
>;

/** 枚举和匹配共用同一份目录，分组保留同名模型的供应商差异。 */
export type PiModelIndex = Readonly<{
  models: readonly PiCatalogModel[];
  match_models(configured_id: string): readonly PiCatalogModel[];
}>;

/** 剥离命名空间前缀，提取最后一个 `/` 之后的有效模型 ID（小写）。 */
export function extract_effective_model_id(id: string): string {
  const trimmed = id.trim();
  const slash = trimmed.lastIndexOf("/");
  return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();
}

/** 发布目录时按有效模型 ID 分组保留全部供应商记录，供容量聚合与分级思考选择共用。 */
export function create_pi_model_index(models: readonly PiCatalogModel[]): PiModelIndex {
  const by_id = new Map<string, PiCatalogModel[]>();
  for (const model of models) {
    const id = extract_effective_model_id(model.id);
    if (id === "") continue;
    const matches = by_id.get(id);
    if (matches === undefined) by_id.set(id, [model]);
    else matches.push(model);
  }
  return {
    models,
    match_models: (configured_id) => match_model_id(configured_id, by_id),
  };
}

/** 精确项优先，别名必须命中有分隔边界的最长且唯一有效模型 ID。索引键已转为小写。 */
function match_model_id(
  configured_id: string,
  by_id: ReadonlyMap<string, PiCatalogModel[]>,
): readonly PiCatalogModel[] {
  const normalized_id = extract_effective_model_id(configured_id);
  if (normalized_id === "") return [];
  const exact = by_id.get(normalized_id);
  if (exact !== undefined) return exact;

  let longest_length = 0;
  let matches: readonly PiCatalogModel[] = [];
  for (const [id, models] of by_id) {
    if (id.length < longest_length || !contains_model_id(normalized_id, id)) continue;
    matches = id.length === longest_length ? [] : models; // 同长度冲突可由后续更长的命中消解
    longest_length = id.length;
  }
  return matches;
}

const MODEL_ID_WORD_CHARACTER = /[a-z0-9]/u;

/** 字母数字属于模型名，其他字符构成名称匹配边界。 */
function contains_model_id(configured_id: string, id: string): boolean {
  let offset = configured_id.indexOf(id);
  while (offset >= 0) {
    const before = configured_id[offset - 1] ?? "";
    const after = configured_id[offset + id.length] ?? "";
    if (!MODEL_ID_WORD_CHARACTER.test(before) && !MODEL_ID_WORD_CHARACTER.test(after)) return true;
    offset = configured_id.indexOf(id, offset + 1);
  }
  return false;
}
