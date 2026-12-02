import type { LLMRequestBody, LLMRequestResult } from "../../llm/llm-types";

export interface TranslationRequestPort {
  /** 供应商恢复后继续同一逻辑请求，调用方只接收最终响应或取消结果。 */
  request(body: LLMRequestBody, signal: AbortSignal): Promise<LLMRequestResult>;
}
