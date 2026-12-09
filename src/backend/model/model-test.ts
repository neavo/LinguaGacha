import {
  SEARCH_TIMEOUT_MS,
  SEARCH_PROVIDERS,
  has_configured_search_api_key,
  type SearchModelConfig,
} from "../../domain/search";
import { execute_search } from "./search-request";

import crypto from "node:crypto";
import { resolve_dedicated_translation_provider, type ModelConfig } from "../../domain/model";
import { build_dedicated_translation_test_messages } from "../batch-translation/work-unit/dedicated-translation-prompt";
import type { JsonRecord } from "../../domain/json";
import { resolve_app_locale } from "../../domain/app-language";
import { format_i18n_message, type LocaleKey } from "../../shared/i18n";
import * as AppErrors from "../../shared/error";
import type { ConnectionTestResponse, ModelTestResponse } from "../../shared/model-page";
import type { GlobalOperationGate } from "../runtime-operation-gate";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import type { LogManager } from "../log/log-manager";
import { read_request_timeout_ms } from "../llm/llm-request";
import type { LLMClientPort, LLMTextMessage, LLMRequestResult } from "../llm/llm-types";

const SEARCH_TEST_QUERY = "LinguaGacha"; // 搜索连通性测试的固定查询词
const ERROR_BODY_LIMIT = 500; // 非 2xx 响应体错误日志截断长度

/** 连通性测试失败后的归类结果。 */
type ModelTestFailure = {
  reason: string;
  error?: AppErrors.LogError;
};

/** 构造按当前应用语言格式化的翻译函数。 */
function create_translator(config: JsonRecord) {
  const locale = resolve_app_locale(config["app_language"]);
  return (key: LocaleKey, params?: Record<string, string>) =>
    format_i18n_message(locale, key, params);
}

/** 模型连通性测试拥有运行租约、取消信号和测试日志。 */
export class ModelTest {
  private active_test: {
    controller: AbortController;
    completion: Promise<unknown>;
  } | null = null; // 退出等待同一次测试收尾
  private disposed = false; // Gateway 排空时阻止已受理但尚未开始的测试启动
  /** 模型连通性测试沿用实际请求入口与应用级租约。 */
  constructor(
    private readonly llm_client: LLMClientPort,
    private readonly runtime_gate: GlobalOperationGate,
    private readonly log_manager?: Pick<LogManager, "info" | "warning">,
    private readonly auth?: ChatGPTAuthService,
  ) {}
  /** 沿用实际 LLM 请求入口执行单模型连通性测试。 */
  public run(config: JsonRecord, model: ModelConfig): Promise<ModelTestResponse> {
    return this.run_exclusive((signal) => this.execute_model_test(config, model, signal));
  }

  /** 沿用工作区的请求协议，将传输结果转换为用户可读的测试反馈。 */
  public run_search(config: JsonRecord, model: SearchModelConfig): Promise<ConnectionTestResponse> {
    return this.run_exclusive(async (signal) => {
      const t = create_translator(config);
      const started_at = Date.now();
      const log = { source: "model" } as const;
      this.log_manager?.info(`${SEARCH_PROVIDERS[model.id].name}: ${SEARCH_TEST_QUERY}`, log);
      let error_reason = "";
      try {
        const response = await execute_search(model, SEARCH_TEST_QUERY, signal);
        if (response.status < 200 || response.status >= 300)
          error_reason = `HTTP ${response.status}: ${response.body.slice(0, ERROR_BODY_LIMIT)}`;
        else if (!response.body.trim()) error_reason = t("app.log.model_response_invalid");
        else this.log_manager?.info(response.body, log);
      } catch (error) {
        if (signal.aborted) error_reason = "请求已取消。";
        else if (!has_configured_search_api_key(model.api_key))
          error_reason = t("model_page.feedback.search_api_key_not_configured");
        else if (error instanceof Error && error.name === "TimeoutError")
          error_reason = t("app.log.api_test_timeout", {
            SECONDS: String(SEARCH_TIMEOUT_MS / 1000),
          });
        else error_reason = error instanceof Error ? error.message : String(error);
      }
      const result_msg = error_reason || t("app.log.model_test_succeeded");
      const response_time_ms = Math.max(0, Date.now() - started_at);
      if (error_reason) this.log_manager?.warning(result_msg, log);
      else this.log_manager?.info(`${result_msg} (${response_time_ms} ms)`, log);
      return { success: !error_reason, result_msg, error_reason, response_time_ms };
    });
  }

  /** 独占运行租约。先登记取消与等待入口，再派发请求。 */
  private async run_exclusive<T>(execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) throw new AppErrors.AppError("runtime.disposed");
    const lease = this.runtime_gate.begin_runtime("model_test");
    const controller = new AbortController();
    const completion = Promise.resolve().then(() => execute(controller.signal));
    this.active_test = { controller, completion };
    try {
      return await completion;
    } finally {
      this.active_test = null;
      this.runtime_gate.finish_runtime(lease);
    }
  }

  /** 中断在途测试并等待其释放运行租约，中断引发的错误交由发起调用方处理。 */
  public async dispose(): Promise<void> {
    this.disposed = true;
    const active = this.active_test;
    if (active === null) return;
    active.controller.abort();
    await Promise.allSettled([active.completion]);
  }

  /** 配置副本在派发前固定，设置变更只影响后续请求。 */
  private async execute_model_test(
    config: JsonRecord,
    model: ModelConfig,
    signal: AbortSignal,
  ): Promise<ModelTestResponse> {
    signal.throwIfAborted();
    const auth_session = model.auth === "siwc" ? this.auth?.bind() : undefined; // ChatGPT 测试绑定当前登录会话
    const t = create_translator(config);
    const messages = build_test_messages(model);
    this.log_manager?.info(`${t("app.log.test_instruction")}\n${JSON.stringify(messages)}`, {
      source: "model",
    });
    const started_at = Date.now();
    const result = await this.llm_client.request(
      {
        run_id: crypto.randomUUID(),
        work_unit_id: "model-test",
        ...(auth_session === undefined ? {} : { auth_session }),
        model,
        config_snapshot: config,
        messages,
      },
      signal,
    );
    const response_time_ms = Math.max(0, Date.now() - started_at);
    const failure = read_failure(result, config, t);
    if (failure) {
      this.log_manager?.warning(t("app.log.api_test_fail"), {
        source: "model",
        error: failure.error ?? AppErrors.log_error_from_message(failure.reason),
      });
    } else if (this.log_manager) {
      if (result.response_think !== "") {
        this.log_manager.info(`${t("app.log.thinking_process")}\n${result.response_think}`, {
          source: "model",
        });
      }
      this.log_manager.info(`${t("app.log.model_response")}\n${result.response_result}`, {
        source: "model",
      });
      this.log_manager.info(
        t("app.log.model_test_result", {
          CT: result.output_tokens.toString(),
          PT: result.input_tokens.toString(),
          RT: result.reasoning_tokens.toString(),
          TIME: (response_time_ms / 1000).toFixed(2),
        }),
        { source: "model" },
      );
    }
    return {
      success: failure === null,
      result_msg: failure?.reason ?? t("app.log.model_test_succeeded"),
      input_tokens: result.input_tokens,
      reasoning_tokens: result.reasoning_tokens,
      output_tokens: result.output_tokens,
      response_time_ms,
      error_reason: failure?.reason ?? "",
    };
  }
}

/** 专用翻译模型复用纯文本测试指令，其余模型用 JSON。 */
function build_test_messages(model: ModelConfig): LLMTextMessage[] {
  const dedicated_provider = resolve_dedicated_translation_provider(model);
  if (dedicated_provider !== null) {
    return build_dedicated_translation_test_messages(dedicated_provider);
  }
  return [
    {
      role: "system",
      content: "任务目标是将内容文本翻译成中文，译文必须严格保持原文的格式。",
    },
    {
      role: "user",
      content: '{"0":"魔導具師ダリヤはうつむかない"}',
    },
  ];
}

/** 传输错误保留结构化诊断，空正文独立标为无效响应。 */
function read_failure(
  result: LLMRequestResult,
  config: JsonRecord,
  t: (key: LocaleKey, params?: Record<string, string>) => string,
): ModelTestFailure | null {
  if (result.cancelled) {
    return { reason: "请求已取消。" };
  }
  if (result.timeout) {
    return {
      reason: t("app.log.api_test_timeout", {
        SECONDS: String(read_request_timeout_ms(config) / 1000),
      }),
    };
  }
  const error = result.request_error ?? result.response_error;
  if (error !== undefined) {
    return { reason: error.message, error };
  }
  if (result.response_result.trim() === "") {
    return { reason: t("app.log.model_response_invalid") };
  }
  return null;
}
