import type { AcpService } from "../acp/acp-service";
import crypto from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { LogManager } from "../log/log-manager";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import { list_available_models } from "../llm/provider-model-list";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { adjust_model_thinking_level, resolve_model_capability } from "../llm/model-capability";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import type { PiModelIndex } from "../llm/pi-model-index";
import type { LLMClientPort, LLMTextMessage, LLMRequestResult } from "../llm/llm-types";
import { collect_api_keys, read_model_request_snapshot } from "../llm/llm-request";
import {
  MODEL_USAGES,
  AGENT_FUNCTION_USAGES,
  Model,
  is_model_thinking_level,
  resolve_pinned_model_order,
  get_model_access,
  normalize_model_selection,
  type CustomModelType,
  type ModelApiFormat,
  type ModelConfig,
  type ModelSelection,
  type ModelType,
} from "../../domain/model";
import { is_json_record, type JsonRecord, type MutableJsonRecord } from "../../domain/json";
import { normalize_setting_snapshot } from "../../domain/setting";
import {
  read_config_model_preset_records,
  read_config_model_records,
  read_model_resource,
} from "./model-config-resolver";
import { resolve_app_locale } from "../../domain/app-language";
import { format_i18n_message, type LocaleKey } from "../../shared/i18n";
import * as AppErrors from "../../shared/error";
import { default_native_fs } from "../../native/native-fs";
import type { GlobalOperationGate } from "../runtime-operation-gate";
import type { ModelSelectionSnapshot } from "../../shared/model-selection";
import type { ModelListResult } from "../../shared/model-catalog";
import type {
  ModelCopyResponse,
  ModelPageSnapshotResponse,
  ModelTestKeyResult,
  ModelTestResponse,
} from "../../shared/model-page";
import { resolve_model_endpoint } from "../../domain/model-endpoint";

type ModelTestFailure = {
  reason: string;
  error?: AppErrors.LogError;
};

// Agent 容量是原子数值对，不接受领域协议外的嵌套字段。
const MODEL_AGENT_PATCH_KEYS = new Set(["context_window", "max_output_tokens"]);

/**
 * 封装模型配置 CRUD 与按用途选择；任务执行时由调用方解析不可变模型快照
 */
export class ModelService {
  private active_test: {
    controller: AbortController;
    completion: Promise<ModelTestResponse>;
  } | null = null; // 退出等待同一次测试收尾
  private disposed = false; // Gateway 排空时阻止已受理但尚未开始的测试启动
  private readonly paths: AppPathService; // 提供模型内置预设目录
  private readonly app_setting_service: AppSettingService; // 模型配置唯一持久化入口
  private readonly llm_client: LLMClientPort; // 父线程真实模型请求入口，与任务共用网络边界
  private readonly runtime_gate: GlobalOperationGate; // 接口测试独占运行时，配置管理不占用
  private readonly log_manager: Pick<LogManager, "info" | "warning"> | undefined; // 只记录模型探测诊断
  private readonly native_fs = default_native_fs; // 统一读取内置模型预设文件
  private readonly catalog: PiModelCatalogReader; // 配置归一化与公开快照共用当前能力事实。

  /**
   * 初始化 ModelService 依赖，保持外部写入口清晰
   */
  public constructor(
    paths: AppPathService,
    app_setting_service: AppSettingService,
    llm_client: LLMClientPort,
    runtime_gate: GlobalOperationGate,
    catalog: PiModelCatalogReader,
    log_manager?: Pick<LogManager, "info" | "warning">,
    private readonly auth?: ChatGPTAuthService,
    private readonly acp?: Pick<AcpService, "list_models" | "get_cached_model_capability">,
  ) {
    this.paths = paths;
    this.app_setting_service = app_setting_service;
    this.llm_client = llm_client;
    this.runtime_gate = runtime_gate;
    this.log_manager = log_manager;
    this.catalog = catalog;
  }

  /** 目录候选在运行租约空闲后，以同一次同步写租约归一配置并切换有效目录。 */
  public async apply_catalog(
    catalog: PiModelIndex,
    commit: () => void,
    signal: AbortSignal,
    publish: () => void,
  ): Promise<void> {
    while (!signal.aborted) {
      signal.throwIfAborted();
      try {
        await this.runtime_gate.run_lifecycle(() => {
          signal.throwIfAborted();
          const config = this.app_setting_service.read_setting();
          const previous = read_config_model_records(config);
          const updated = previous.map((model) => this.normalize_model(model, catalog));
          if (!isDeepStrictEqual(updated, previous)) {
            config["models"] = updated;
            this.app_setting_service.save_setting(config);
          }
          commit();
        });
        try {
          publish();
        } catch (error) {
          this.log_manager?.warning("Pi 模型能力目录已应用，事件发布失败。", { error });
        }
        return;
      } catch (error) {
        if (!(error instanceof AppErrors.AppError) || error.code !== "runtime.busy") throw error;
      }
    }
  }

  /**
   * 读取模型页完整快照，供 UI 一次性恢复配置状态
   */
  public get_snapshot(): ModelPageSnapshotResponse {
    const { models, presets } = this.load_setting_with_models(true);
    return this.build_snapshot_response(models, presets);
  }

  /** 读取任务入口直接控制所需的非敏感模型摘要。 */
  public get_selection_snapshot(): ModelSelectionSnapshot {
    const { config, models } = this.load_setting_with_models(true);
    return this.build_selection_snapshot(config, models);
  }

  /**
   * 更新模型白名单字段，避免页面写入未知配置
   */
  public update_model(request: JsonRecord): ModelPageSnapshotResponse {
    const model_id = String(request["model_id"] ?? "");
    const patch_value = request["patch"];
    if (!is_json_record(patch_value)) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const { config, models, presets } = this.load_setting_with_models(false);
    const { index, model } = this.find_model_or_raise(models, model_id);
    models[index] = this.apply_patch(model, patch_value);
    return this.persist_config_and_build_snapshot(config, models, presets);
  }

  /** 模型选择和显式等级在同一配置副本中校验，并由唯一出口保存一次。 */
  public select_model(request: JsonRecord): ModelSelectionSnapshot {
    const target = request["target"];
    if (
      target !== "translation" &&
      target !== "agent" &&
      target !== "agent_batch_translation" &&
      target !== "agent_media"
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "target" },
      });
    }
    const value = request["model_id"];
    if (
      !(value === null && (target === "agent_batch_translation" || target === "agent_media")) &&
      (typeof value !== "string" || value.trim() === "")
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "model_id" },
      });
    }
    const has_level = Object.hasOwn(request, "thinking_level");
    const level = request["thinking_level"];
    if (has_level && (value === null || !is_model_thinking_level(level))) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "thinking_level" },
      });
    }
    const model_id = typeof value === "string" ? value.trim() : null;
    const { config, models } = this.load_setting_with_models(false);
    if (model_id !== null) {
      const { index, model } = this.find_model_or_raise(models, model_id);
      if (has_level && is_model_thinking_level(level)) {
        const capability = resolve_model_capability(model, this.catalog.read());
        if (!capability.available_thinking_levels.includes(level)) {
          throw new AppErrors.AppError("request.validation_failed", {
            public_details: { field: "thinking_level" },
          });
        }
        models[index] = { ...model, thinking: { level } };
      }
    }
    const selection = normalize_model_selection(config["model_selection"]);
    if (target === "agent_batch_translation" || target === "agent_media")
      selection[target] = model_id;
    else if (model_id !== null) selection[target] = model_id;
    config["model_selection"] = selection;
    const saved_models = this.persist_config(config, models);
    return this.build_selection_snapshot(config, saved_models);
  }

  /**
   * 新增自定义模型，避免调用方复制默认字段补齐规则
   */
  public add_model(request: JsonRecord): ModelPageSnapshotResponse {
    const model_type = String(request["model_type"] ?? "");
    if (!Model.is_custom_type(model_type)) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { model_type },
      });
    }
    const { config, models, presets } = this.load_setting_with_models(false);
    models.push(this.build_custom_model(model_type));
    return this.persist_config_and_build_snapshot(config, models, presets);
  }

  /** 按当前协议复制完整配置，一次保存副本身份、名称和目标分类。 */
  public copy_model(request: JsonRecord): ModelCopyResponse {
    const model_id = request["model_id"];
    if (typeof model_id !== "string" || model_id.trim() === "") {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "model_id" },
      });
    }
    const { config, models, presets } = this.load_setting_with_models(false);
    const { model: source } = this.find_model_or_raise(models, model_id);
    const model_type = Model.resolve_custom_type(source.api_format);
    if (model_type === null) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "api_format" },
      });
    }
    const base_name = this.t(config["app_language"], "model_page.copy_name", {
      NAME: source.name,
    });
    const existing_names = new Set(models.map((model) => model.name));
    let name = base_name;
    for (let suffix = 2; existing_names.has(name); suffix += 1) {
      name = `${base_name}_${suffix}`;
    }
    // 模型编辑按字段替换配置，复制时只需分配新身份和分类。
    const copy = {
      ...source,
      id: crypto.randomUUID(),
      type: model_type,
      name,
    };
    models.push(copy);
    return {
      ...this.persist_config_and_build_snapshot(config, models, presets),
      copied_model_id: copy.id, // 让消费方按身份定位结果，展示顺序只负责排列。
    };
  }

  /**
   * 删除模型并为所有引用该模型的用途重选，防止配置留下悬空引用
   */
  public delete_model(request: JsonRecord): ModelPageSnapshotResponse {
    const model_id = String(request["model_id"] ?? "");
    const { config, models, presets } = this.load_setting_with_models(false);
    const { index, model } = this.find_model_or_raise(models, model_id);
    if (this.find_preset_model(model, presets) !== undefined) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    models.splice(index, 1);
    const selection = normalize_model_selection(config["model_selection"]);
    const fallback = this.pick_selection_fallback(models, model.type);
    for (const usage of MODEL_USAGES) {
      if (selection[usage] === model_id) {
        selection[usage] = fallback?.id ?? "";
      }
    }
    config["model_selection"] = selection;
    return this.persist_config_and_build_snapshot(config, models, presets);
  }

  /**
   * 用内置预设重置模型，保持 preset 事实来自资源目录
   */
  public reset_preset_model(request: JsonRecord): ModelPageSnapshotResponse {
    const model_id = String(request["model_id"] ?? "");
    const { config, models, presets } = this.load_setting_with_models(false);
    const { index, model } = this.find_model_or_raise(models, model_id);
    if (model.type !== "PRESET") {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const preset = this.find_preset_model(model, presets);
    if (preset === undefined) {
      throw new AppErrors.AppError("model.not_found");
    }
    models[index] = this.normalize_model(preset);
    return this.persist_config_and_build_snapshot(config, models, presets);
  }

  /**
   * 重排同组模型，确保 ordered ids 完整覆盖当前分组
   */
  public reorder_model(request: JsonRecord): ModelPageSnapshotResponse {
    const ordered_ids_raw = request["ordered_model_ids"];
    if (!Array.isArray(ordered_ids_raw)) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const ordered_ids = ordered_ids_raw.map((value) => String(value).trim()).filter(Boolean);
    const first_id = ordered_ids[0];
    if (first_id === undefined) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const { config, models, presets } = this.load_setting_with_models(false);
    const { model: first } = this.find_model_or_raise(models, first_id);
    const group = models.filter((model) => model.type === first.type);
    const by_id = new Map(group.map((model) => [model.id, model]));
    if (group.length !== ordered_ids.length) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    // 按请求顺序消费同组 ID，每个 ID 只能用一次。保存时再按分类稳定排序。
    const reordered = models.filter((model) => model.type !== first.type);
    for (const id of ordered_ids) {
      const model = by_id.get(id);
      if (model === undefined) throw new AppErrors.AppError("request.validation_failed");
      reordered.push(model);
      by_id.delete(id);
    }
    return this.persist_config_and_build_snapshot(config, reordered, presets);
  }

  /**
   * Vertex 生成权限不能证明目录权限，因此 API Key 使用已有目录候选。
   */
  public async list_available_models(request: JsonRecord): Promise<ModelListResult> {
    const { models } = this.load_setting_with_models(false);
    const { model } = this.find_model_or_raise(models, String(request["model_id"] ?? ""));
    const endpoint = resolve_model_endpoint(model.api_url, model.api_format, model.model_id);
    if (endpoint.api === "antigravity-acp") {
      if (!this.acp) throw new AppErrors.AppError("runtime.internal_invariant");
      return { models: await this.acp.list_models() };
    }
    const candidates =
      endpoint.api === "google-vertex"
        ? [
            ...new Map(
              this.catalog
                .read()
                .models.filter(
                  (entry) =>
                    entry.api === "google-vertex" &&
                    (entry.input === undefined || entry.input.includes("text")),
                )
                .map((entry) => [entry.id, { id: entry.id, name: entry.name ?? entry.id }]),
            ).values(),
          ].sort((left, right) => left.id.localeCompare(right.id))
        : await list_available_models(model, endpoint.base_url, this.auth);
    return { models: candidates };
  }

  /**
   * 接口测试独占运行租约；固定配置后登记完成链，供退出取消和等待。
   */
  public async test_model(request: JsonRecord): Promise<ModelTestResponse> {
    if (this.disposed) throw new AppErrors.AppError("runtime.disposed");
    const { config, models } = this.load_setting_with_models(false);
    const { model } = this.find_model_or_raise(models, String(request["model_id"] ?? ""));
    const lease = this.runtime_gate.begin_runtime("model_test");
    const controller = new AbortController();
    const completion = Promise.resolve().then(() =>
      this.execute_model_test(config, model, controller.signal),
    );
    this.active_test = { controller, completion };
    try {
      return await completion;
    } finally {
      this.active_test = null;
      this.runtime_gate.finish_runtime(lease);
    }
  }

  /** 请求失败由调用者报告；关闭只等待它退出并让 test_model 释放 lease。 */
  public async dispose(): Promise<void> {
    this.disposed = true;
    const active = this.active_test;
    if (active === null) return;
    active.controller.abort();
    await Promise.allSettled([active.completion]);
  }

  /** 配置副本在首个请求前固定；多 Key 测试共用同一取消信号。 */
  private async execute_model_test(
    config: JsonRecord,
    model: ModelConfig,
    signal: AbortSignal,
  ): Promise<ModelTestResponse> {
    const access = get_model_access(model);
    const auth_session = access === "chatgpt" ? this.auth?.bind() : undefined;
    const keys = access !== "api_key" ? [""] : collect_api_keys(model.api_key);
    const key_results: ModelTestKeyResult[] = [];
    const app_language = config["app_language"];
    const messages = this.build_model_test_messages(model.api_format);
    for (const api_key of keys) {
      signal.throwIfAborted();
      const model_for_test = { ...model, api_key };
      const masked_key =
        access === "chatgpt"
          ? "ChatGPT"
          : model.api_format === "AntigravityACP"
            ? "Antigravity CLI"
            : this.mask_api_key(api_key);
      this.log_model_test_key_start(app_language, masked_key, messages);
      const started_at = Date.now();
      const result = await this.llm_client.request(
        {
          run_id: crypto.randomUUID(),
          work_unit_id: "model-test",
          ...(auth_session === undefined ? {} : { auth_session }),
          model: model_for_test,
          config_snapshot: config,
          messages,
        },
        signal,
      );
      const response_time_ms = Math.max(0, Date.now() - started_at);
      const failure = this.build_model_test_failure(result, config);
      if (failure === null) {
        this.log_model_test_success(app_language, result, response_time_ms);
      } else {
        this.log_model_test_failure(app_language, failure);
      }
      key_results.push({
        masked_key,
        success: failure === null,
        input_tokens: result.input_tokens,
        reasoning_tokens: result.reasoning_tokens,
        output_tokens: result.output_tokens,
        response_time_ms,
        error_reason: failure?.reason ?? "",
      });
    }
    const success_count = key_results.filter((item) => item.success).length;
    const failure_count = key_results.length - success_count;
    const result_msg = this.t(app_language, "app.log.api_test_result", {
      COUNT: key_results.length.toString(),
      FAILURE: failure_count.toString(),
      SUCCESS: success_count.toString(),
    });
    this.log_model_test_summary(app_language, result_msg, key_results);
    return {
      success: failure_count === 0,
      result_msg,
      total_count: key_results.length,
      success_count,
      failure_count,
      total_response_time_ms: key_results.reduce((sum, item) => sum + item.response_time_ms, 0),
      key_results,
    };
  }

  /**
   * 模型测试提示词保持旧入口语义，Sakura 继续走纯文本翻译请求
   */
  private build_model_test_messages(api_format: ModelApiFormat): LLMTextMessage[] {
    if (api_format === "SakuraLLM") {
      return [
        {
          role: "system",
          content:
            "你是一个轻小说翻译模型，可以流畅通顺地以日本轻小说的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，不擅自添加原文中没有的代词。",
        },
        {
          role: "user",
          content: "将下面的日文文本翻译成中文：魔導具師ダリヤはうつむかない",
        },
      ];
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

  /**
   * 将模型测试请求事实转成单个密钥的失败摘要和结构化诊断。
   */
  private build_model_test_failure(
    result: LLMRequestResult,
    config: JsonRecord,
  ): ModelTestFailure | null {
    if (result.cancelled) {
      return { reason: "请求已取消。" };
    }
    if (result.timeout) {
      return {
        reason: this.t(config["app_language"], "app.log.api_test_timeout", {
          SECONDS: String(normalize_setting_snapshot(config).request_timeout),
        }),
      };
    }
    const error = result.request_error ?? result.response_error;
    if (error !== undefined) {
      return { reason: error.message, error };
    }
    if (result.response_result.trim() === "") {
      return { reason: this.t(config["app_language"], "app.log.model_response_invalid") };
    }
    return null;
  }

  /**
   * 每个密钥单独记录脱敏 key 与实际请求消息，便于对应探测结果。
   */
  private log_model_test_key_start(
    app_language: unknown,
    masked_key: string,
    messages: LLMTextMessage[],
  ): void {
    this.log_manager?.info(`${this.t(app_language, "app.log.api_test_key")}\n${masked_key}`, {
      source: "model",
    });
    this.log_manager?.info(
      `${this.t(app_language, "app.log.request_messages")}\n${this.format_model_test_messages_for_log(messages)}`,
      { source: "model" },
    );
  }

  /**
   * 成功响应先输出思考与正文，统计结束该日志组。
   */
  private log_model_test_success(
    app_language: unknown,
    result: LLMRequestResult,
    response_time_ms: number,
  ): void {
    if (result.response_think !== "") {
      this.log_manager?.info(
        `${this.t(app_language, "app.log.thinking_process")}\n${result.response_think}`,
        { source: "model", console_group_end: false },
      );
    }
    this.log_manager?.info(
      `${this.t(app_language, "app.log.model_response")}\n${result.response_result}`,
      { source: "model", console_group_end: false },
    );
    this.log_manager?.info(
      this.t(app_language, "app.log.task_result", {
        STATUS: this.t(app_language, "app.log.all_succeeded"),
        CT: result.output_tokens.toString(),
        PT: result.input_tokens.toString(),
        RT: result.reasoning_tokens.toString(),
        TIME: (response_time_ms / 1000).toFixed(2),
      }),
      { source: "model" },
    );
  }

  /**
   * 模型测试失败日志只把稳定摘要放进 message，具体原因进入结构化错误字段。
   */
  private log_model_test_failure(app_language: unknown, failure: ModelTestFailure): void {
    const error = failure.error ?? AppErrors.log_error_from_message(failure.reason);
    this.log_manager?.warning(this.t(app_language, "app.log.api_test_fail"), {
      source: "model",
      error,
    });
  }

  /**
   * 汇总全部密钥结果；失败列表只输出脱敏 key。
   */
  private log_model_test_summary(
    app_language: unknown,
    result_msg: string,
    key_results: readonly ModelTestKeyResult[],
  ): void {
    this.log_manager?.info(result_msg, { source: "model" });
    const failed_keys = key_results
      .filter((item) => !item.success)
      .map((item) => item.masked_key)
      .filter(Boolean);
    if (failed_keys.length > 0) {
      this.log_manager?.warning(
        `${this.t(app_language, "app.log.api_test_result_failure")}\n${failed_keys.join("\n")}`,
        { source: "model" },
      );
    }
  }

  /**
   * 沿用既有 Python repr 日志形状，方便用户复核实际 messages。
   */
  private format_model_test_messages_for_log(messages: LLMTextMessage[]): string {
    const rows = messages.map(
      (message) =>
        `{'role': '${this.escape_python_repr(message.role)}', 'content': '${this.escape_python_repr(
          message.content,
        )}'}`,
    );
    return `[${rows.join(", ")}]`;
  }

  /**
   * 只转义反斜杠和单引号，配合上方 repr 形状。
   */
  private escape_python_repr(value: string): string {
    return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  }

  /**
   * 模型日志和自动命名按当前应用语言解析。
   */
  private t(app_language: unknown, key: LocaleKey, params: Record<string, string> = {}): string {
    return format_i18n_message(resolve_app_locale(app_language), key, params);
  }

  /**
   * API Key 日志与响应只展示脱敏结果，避免页面 toast 泄露密钥
   */
  private mask_api_key(key: string): string {
    const normalized_key = key.trim();
    if (normalized_key === "") {
      return "";
    }
    if (normalized_key.length <= 8) {
      return "*".repeat(Math.max(4, normalized_key.length));
    }
    if (normalized_key.length <= 16) {
      return `${normalized_key.slice(0, 2)}${"*".repeat(normalized_key.length - 4)}${normalized_key.slice(-2)}`;
    }
    return `${normalized_key.slice(0, 8)}${"*".repeat(normalized_key.length - 16)}${normalized_key.slice(-8)}`;
  }

  /**
   * 保存配置后立即重建快照，保证响应反映持久化结果
   */
  private persist_config_and_build_snapshot(
    config: MutableJsonRecord,
    models: readonly ModelConfig[],
    presets: ReadonlyMap<string, JsonRecord>,
  ): ModelPageSnapshotResponse {
    return this.build_snapshot_response(this.persist_config(config, models), presets);
  }

  /** 保存前统一排序模型并修复悬空选择，所有配置写入共享这一出口。 */
  private persist_config(config: MutableJsonRecord, models: readonly ModelConfig[]): ModelConfig[] {
    const sorted_models = this.update_config_models(config, models);
    this.app_setting_service.save_setting(config);
    return sorted_models;
  }

  /** 选择的回退顺序与写入顺序一致，测试模型也使用这份完整设置快照。 */
  private update_config_models(
    config: MutableJsonRecord,
    models: readonly ModelConfig[],
  ): ModelConfig[] {
    const sorted_models = this.sort_models(models);
    config["models"] = sorted_models;
    config["model_selection"] = this.normalize_selection_for_models(config, sorted_models);
    return sorted_models;
  }

  /**
   * 每次操作只读一份内置目录，初始化、权限校验和响应使用同一份资源事实。
   */
  private load_setting_with_models(persist_defaults: boolean): {
    config: MutableJsonRecord;
    models: ModelConfig[];
    presets: ReadonlyMap<string, JsonRecord>;
  } {
    const presets = new Map(
      read_config_model_preset_records(this.paths, this.native_fs).map((preset) => [
        preset.id,
        preset,
      ]),
    );
    const config = this.app_setting_service.read_setting();
    const previous_models = config["models"];
    const previous_selection = config["model_selection"];
    const models = this.update_config_models(
      config,
      this.initialize_models(
        read_config_model_records(config).map((model) => this.normalize_model(model)),
        presets,
      ),
    );
    // 首次读取可以补齐旧配置。后续刷新只在模型或选择实际变化时写盘。
    if (
      persist_defaults &&
      (!isDeepStrictEqual(previous_models, models) ||
        !isDeepStrictEqual(previous_selection, config["model_selection"]))
    ) {
      this.app_setting_service.save_setting(config);
    }
    return { config, models, presets };
  }

  /**
   * 初始化模型集合，合并用户配置和内置预设
   */
  private initialize_models(
    models: ModelConfig[],
    presets: ReadonlyMap<string, JsonRecord>,
  ): ModelConfig[] {
    const existing_ids = new Set(models.map((model) => model.id));
    for (const [id, preset] of presets) {
      if (!existing_ids.has(id)) {
        models.push(this.normalize_model(preset));
      }
    }
    for (const model_type of Model.custom_types()) {
      if (!models.some((model) => model.type === model_type)) {
        models.push(this.build_custom_model(model_type));
      }
    }
    return models;
  }

  /**
   * 类型保留模型来源与分组，当前目录决定重置和删除权限。
   */
  private find_preset_model(
    model: ModelConfig,
    presets: ReadonlyMap<string, JsonRecord>,
  ): JsonRecord | undefined {
    return model.type === "PRESET" ? presets.get(model.id) : undefined;
  }

  /**
   * 构造自定义模型默认值，避免新增入口散落字段定义
   */
  private build_custom_model(model_type: CustomModelType): ModelConfig {
    const template_path = path.join(
      this.paths.get_model_preset_dir(),
      Model.resolve_template_filename(model_type),
    );
    const template = read_model_resource(template_path, this.native_fs);
    if (!is_json_record(template)) {
      throw new AppErrors.AppError("file.invalid_structure", {
        diagnostic_context: { path: template_path },
      });
    }
    return this.normalize_model({ ...template, id: crypto.randomUUID(), type: model_type });
  }

  /**
   * 归一模型对象并同步能力派生字段；已有 ID 不重新取 UUID，避免初始化消耗新增模型的确定 ID。
   * 思考等级在这里统一修正，保证快照与持久化模型不会暴露当前模型不支持的值。
   */
  private normalize_model(model: JsonRecord, catalog = this.catalog.read()): ModelConfig {
    const normalized = Model.from_json(model, "").to_json();
    // 空 ID 在模型页无法寻址，在配置入口补齐后随下一次保存固定。
    if (normalized.id.trim() === "") normalized.id = crypto.randomUUID();
    const capability = resolve_model_capability(normalized, catalog, this.acp);
    const thinking_level = adjust_model_thinking_level(
      normalized.thinking.level,
      capability.available_thinking_levels,
    );
    return {
      ...normalized,
      agent: capability.agent_config,
      thinking: { level: thinking_level },
    };
  }

  /**
   * 仅应用允许字段，防止模型配置被任意键污染
   */
  private apply_patch(model: ModelConfig, patch: JsonRecord): ModelConfig {
    const result: JsonRecord = { ...model };
    for (const [key, value] of Object.entries(patch)) {
      switch (key) {
        case "name":
        case "api_url":
        case "api_key":
        case "model_id":
          result[key] = String(value ?? "");
          break;
        case "agent":
        case "thinking":
        case "threshold":
        case "generation":
        case "request":
          if (
            !is_json_record(value) ||
            (key === "agent" &&
              Object.keys(value).some((field) => !MODEL_AGENT_PATCH_KEYS.has(field)))
          ) {
            throw new AppErrors.AppError("request.validation_failed", {
              public_details: { field: key },
            });
          }
          result[key] = { ...model[key], ...value };
          break;
        default:
          throw new AppErrors.AppError("request.validation_failed", {
            public_details: { field: key },
          });
      }
    }
    if (get_model_access(model) === "chatgpt")
      read_model_request_snapshot(result, { user_agent: "", session_id: "" });
    return this.normalize_model(result);
  }

  /**
   * 按分类稳定排序，保留各分类内部顺序。
   */
  private sort_models(models: readonly ModelConfig[]): ModelConfig[] {
    return [...models].sort((a, b) => {
      return (
        Model.resolve_type_sort_order(a.type) - Model.resolve_type_sort_order(b.type) ||
        resolve_pinned_model_order(a) - resolve_pinned_model_order(b)
      );
    });
  }

  /**
   * 查找模型位置并给出业务错误，避免静默错写
   */
  private find_model_or_raise(
    models: readonly ModelConfig[],
    model_id: string,
  ): { index: number; model: ModelConfig } {
    const index = models.findIndex((model) => model.id === model_id);
    const model = models[index];
    if (model === undefined) {
      throw new AppErrors.AppError("model.not_found");
    }
    return { index, model };
  }

  /**
   * 删除已选模型时按同类型、预设、列表首项的顺序重选
   */
  private pick_selection_fallback(
    models: readonly ModelConfig[],
    target_type: ModelType,
  ): ModelConfig | undefined {
    return (
      models.find((model) => model.type === target_type) ??
      models.find((model) => model.type === "PRESET") ??
      models[0]
    );
  }

  /** 只保留仍存在的模型 ID，失效用途统一回退排序后的首项。 */
  private normalize_selection_for_models(
    config: JsonRecord,
    models: readonly ModelConfig[],
  ): ModelSelection {
    const selection = normalize_model_selection(config["model_selection"]);
    const available_ids = new Set(models.map((model) => model.id));
    const fallback_id = models[0]?.id ?? "";
    for (const usage of MODEL_USAGES) {
      if (!available_ids.has(selection[usage])) {
        selection[usage] = fallback_id;
      }
    }
    for (const usage of AGENT_FUNCTION_USAGES) {
      if (selection[usage] !== null && !available_ids.has(selection[usage]))
        selection[usage] = null;
    }
    return selection;
  }

  /**
   * 设置服务缓存了写入的模型配置，管理快照须独立持有嵌套配置。
   */
  private build_snapshot_response(
    models: readonly ModelConfig[],
    presets: ReadonlyMap<string, JsonRecord>,
  ): ModelPageSnapshotResponse {
    const catalog = this.catalog.read();
    return {
      snapshot: {
        models: models.map((model) => ({
          ...structuredClone(model),
          can_reset: this.find_preset_model(model, presets) !== undefined,
          available_thinking_levels: [
            ...resolve_model_capability(model, catalog, this.acp).available_thinking_levels,
          ],
        })),
      },
    };
  }

  /** 生成任务入口需要的窄快照，只公开模型选择与直接控制所需的非敏感配置。 */
  private build_selection_snapshot(
    config: JsonRecord,
    models: readonly ModelConfig[],
  ): ModelSelectionSnapshot {
    const catalog = this.catalog.read();
    return {
      model_selection: normalize_model_selection(config["model_selection"]),
      models: models.map((model) => {
        const capability = resolve_model_capability(model, catalog, this.acp);
        return {
          id: model.id,
          type: model.type,
          name: model.name,
          agent_limits: capability.agent_limits,
          thinking_level: model.thinking.level,
          available_thinking_levels: [...capability.available_thinking_levels],
        };
      }),
    };
  }
}
