import { CHATGPT_BASE_URL, type ModelAuthMode, type ModelProtocol } from "./model-provider";

/** 地址规则对应 SDK 的默认值与路径拼接，升级时按行尾来源核对。 */
type ModelEndpoint = Readonly<{
  default_base_url: string; // 用户地址为空时 SDK 实际使用的根地址
  endpoint_suffix_pattern?: RegExp; // SDK 会自行追加的末尾路径，用户填入时去掉
  request_path: string; // SDK 在根地址后追加的生成端点
}>;

// OpenAI 系协议共用根地址规则，只有生成端点不同。
const OPENAI_ENDPOINT = {
  default_base_url: "https://api.openai.com/v1", // `openai/client.mjs`
  endpoint_suffix_pattern: /\/(?:chat\/completions|responses)$/iu,
  request_path: "/chat/completions", // `openai/resources/chat/completions/completions.mjs`
};
const MODEL_ENDPOINTS: Readonly<Record<Exclude<ModelProtocol, "antigravity-acp">, ModelEndpoint>> =
  {
    "openai-completions": OPENAI_ENDPOINT,
    "openai-responses": {
      ...OPENAI_ENDPOINT,
      request_path: "/responses", // `openai/resources/responses/responses.mjs`
    },
    "anthropic-messages": {
      default_base_url: "https://api.anthropic.com", // `@anthropic-ai/sdk/client.mjs`
      endpoint_suffix_pattern: /\/v1(?:\/messages)?$/iu,
      request_path: "/v1/messages", // `@anthropic-ai/sdk/resources/messages/messages.mjs`
    },
    "google-vertex": {
      default_base_url: "https://aiplatform.googleapis.com/v1",
      request_path: "/{model}:streamGenerateContent?alt=sse",
    },
    "mistral-conversations": {
      default_base_url: "https://api.mistral.ai",
      endpoint_suffix_pattern: /\/(?:v1(?:\/chat\/completions)?)$/iu,
      request_path: "/v1/chat/completions",
    },
    "google-generative-ai": {
      default_base_url: "https://generativelanguage.googleapis.com/v1beta", // `@google/genai/dist/node/index.mjs`
      request_path: "/{model}:streamGenerateContent?alt=sse", // 同文件的 `generateContentStreamInternal`
    },
  };
const GOOGLE_API_VERSION_SEGMENT_PATTERN = /\/v1(?:beta|alpha)?\d*$/iu; // 用户显式填写的版本段原样保留
const GOOGLE_DEFAULT_API_VERSION = "/v1beta"; // Pi 关闭 SDK 版本拼接，缺省版本由这里补齐
const VERTEX_PATH_PATTERN =
  /^(?:\/(v1(?:beta\d+)?))?(?:\/(projects\/[^/]+\/locations\/[^/]+))?(?:\/publishers\/google)?$/u; // Vertex 根路径：[版本]/[项目与区域]/publishers/google
const VERTEX_MODEL_PATTERN =
  /^(?:(projects\/[^/]+\/locations\/[^/]+)\/)?publishers\/google\/models\/([^/]+)$/u; // Vertex 完整模型资源路径：[项目与区域/]publishers/google/models/<短名>

/** 配置可暂时处于编辑中的无效状态，调用入口负责阻止发送并反馈错误。 */
export type ResolvedModelEndpoint = Readonly<{
  base_url: string; // 模型列表和请求预览使用的 API 根地址，含版本与作用域。
  model_id: string; // SDK 模型身份不包含 Vertex 项目与区域，避免影响其型号判断。
  error: "vertex_path" | "vertex_model" | "vertex_scope" | null;
}>;

/** 按已选协议解析地址；Vertex 的项目与区域进入根地址。 */
export function resolve_model_endpoint(
  api_url: string,
  protocol: ModelProtocol,
  model_id: string,
  default_base_url?: string,
  auth?: ModelAuthMode,
): ResolvedModelEndpoint {
  if (protocol === "antigravity-acp") return { base_url: "", model_id, error: null };
  // ChatGPT OAuth 端点由认证模式固定，忽略外部传入的自定义地址。
  if (auth === "siwc") return { base_url: CHATGPT_BASE_URL, model_id, error: null };
  const normalized = (
    api_url.trim() ||
    default_base_url ||
    MODEL_ENDPOINTS[protocol].default_base_url
  ).replace(/\/+$/u, "");
  if (protocol === "google-vertex") {
    const url = URL.parse(normalized);
    if (!url || !["http:", "https:"].includes(url.protocol))
      return { base_url: normalized, model_id, error: "vertex_path" };
    const path = VERTEX_PATH_PATTERN.exec(url.pathname.replace(/\/+$/u, "")); // 分组为版本与项目作用域。
    const resource = VERTEX_MODEL_PATTERN.exec(model_id); // 分组为项目作用域与模型短名。
    const short_id = resource?.[2] ?? model_id.replace(/^models\//u, "");
    const scope = resource?.[1] ?? path?.[2];
    // 错误优先级：根路径非法（含查询串/锚点）> 路径与模型资源作用域冲突 > 模型短名非法。
    const error =
      path === null || url.search !== "" || url.hash !== ""
        ? "vertex_path"
        : resource?.[1] !== undefined && path[2] !== undefined && resource[1] !== path[2]
          ? "vertex_scope"
          : short_id === "" || /[\s/?:#]/u.test(short_id)
            ? "vertex_model"
            : null;
    return {
      base_url: `${url.origin}/${path?.[1] ?? "v1"}${scope === undefined ? "" : `/${scope}`}`,
      model_id: short_id,
      error,
    };
  }
  const endpoint = MODEL_ENDPOINTS[protocol];
  const base_url =
    protocol === "google-generative-ai"
      ? GOOGLE_API_VERSION_SEGMENT_PATTERN.test(normalized)
        ? normalized
        : `${normalized}${GOOGLE_DEFAULT_API_VERSION}`
      : endpoint.endpoint_suffix_pattern === undefined
        ? normalized
        : normalized.replace(endpoint.endpoint_suffix_pattern, "");
  return {
    base_url,
    model_id,
    error: null,
  };
}

/** 显式默认值让请求、列表、能力匹配和预览共用同一 API 根地址。 */
export function resolve_model_base_url(api_url: string, protocol: ModelProtocol): string {
  return resolve_model_endpoint(api_url, protocol, "").base_url;
}

/** 切换协议时，空地址和按旧协议解析后等价的地址都跟随供应商默认值。 */
export function is_default_provider_api_url(
  api_url: string,
  protocol: ModelProtocol,
  default_url: string | undefined,
): boolean {
  if (!api_url.trim()) return true;
  if (!default_url?.trim()) return false;
  const current = resolve_model_endpoint(api_url, protocol, "");
  // Vertex 的无效路径也会生成预览根地址，不能据此覆盖用户输入。
  return (
    current.error !== "vertex_path" &&
    current.base_url === resolve_model_base_url(default_url, protocol)
  );
}

/** 预览 SDK 追加生成端点后的请求地址；Google 模型前缀遵循 `@google/genai` 的 `tModel`。 */
export function build_model_request_url(
  api_url: string,
  protocol: ModelProtocol,
  model_id: string,
  default_base_url?: string,
  auth?: ModelAuthMode,
): string {
  if (protocol === "antigravity-acp") return "";
  const endpoint = resolve_model_endpoint(api_url, protocol, model_id, default_base_url, auth);
  // Vertex 固定补 publishers/google/models/ 前缀；Developer API 保留已有 models/ 或 tunedModels/ 前缀。
  const request_model =
    protocol === "google-vertex"
      ? `publishers/google/models/${endpoint.model_id}`
      : endpoint.model_id.startsWith("models/") || endpoint.model_id.startsWith("tunedModels/")
        ? endpoint.model_id
        : `models/${endpoint.model_id}`;
  return `${endpoint.base_url}${MODEL_ENDPOINTS[protocol].request_path.replace("{model}", request_model)}`;
}
