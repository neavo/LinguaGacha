import type { ChatGPTLogoutResponse } from "../../shared/model-auth";
import type { ModelProviderCatalogReader } from "./model-provider-catalog";
import { create_provider_model } from "./model-defaults";
import { migrate_model_settings } from "../migration/model-settings-migration";
import type { AcpService } from "../acp/acp-service";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { LogManager } from "../log/log-manager";
import { AppSettingService } from "../app/app-setting-service";
import { list_available_models } from "../llm/provider-model-list";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { adjust_model_thinking_level, resolve_model_capability } from "../llm/model-capability";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import type { PiModelIndex } from "../llm/pi-model-index";
import type { LLMClientPort, LLMTextMessage, LLMRequestResult } from "../llm/llm-types";
import { read_model_request_snapshot } from "../llm/llm-request";
import {
  MODEL_USAGES,
  DEFAULT_CUSTOM_PROVIDER_ID,
  get_provider_group,
  get_provider_display_name,
  supports_provider_protocol,
  AGENT_FUNCTION_USAGES,
  Model,
  is_model_thinking_level,
  get_model_access,
  normalize_model_selection,
  type ModelProtocol,
  type ModelConfig,
  type ModelSelection,
} from "../../domain/model";
import { is_json_record, type JsonRecord, type MutableJsonRecord } from "../../domain/json";
import { normalize_setting_snapshot } from "../../domain/setting";
import { read_config_model_records } from "./model-config-resolver";
import { resolve_app_locale } from "../../domain/app-language";
import { format_i18n_message, type LocaleKey } from "../../shared/i18n";
import * as AppErrors from "../../shared/error";
import type { GlobalOperationGate } from "../runtime-operation-gate";
import type { ModelSelectionSnapshot } from "../../shared/model-selection";
import type { ModelListResult } from "../../shared/model-catalog";
import type {
  ModelCopyResponse,
  ModelPageSnapshotResponse,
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
  public constructor(
    private readonly app_setting_service: AppSettingService,
    private readonly llm_client: LLMClientPort,
    private readonly runtime_gate: GlobalOperationGate,
    private readonly catalog: PiModelCatalogReader,
    private readonly providers: ModelProviderCatalogReader,
    private readonly log_manager?: Pick<LogManager, "info" | "warning">,
    private readonly auth?: ChatGPTAuthService,
    private readonly acp?: Pick<AcpService, "list_models" | "get_cached_model_capability">,
  ) {}

  /** 后端启动时先迁移模型，CLI 与 Agent 可直接读取同一份设置。 */
  public initialize_settings(): void {
    const config = this.app_setting_service.read_setting();
    const { models, selection } = migrate_model_settings(
      read_config_model_records(config),
      config["model_selection"],
      () => crypto.randomUUID(),
      config["app_language"],
      this.providers,
    );
    for (const model of models) {
      if (!model.id.trim()) model.id = crypto.randomUUID();
    }
    const custom = models.filter((model) => !this.providers.resolve(model.provider).preset);
    const entries = this.providers.list();
    if (!custom.length) {
      const initial = entries.filter((rule) => rule.add_on_init && !rule.preset);
      for (const rule of initial.length
        ? initial
        : [this.providers.resolve(DEFAULT_CUSTOM_PROVIDER_ID)])
        custom.push(create_provider_model(rule, crypto.randomUUID(), config["app_language"]));
    }
    const presets = entries
      .filter((rule) => rule.preset)
      .map(
        (rule) =>
          models.find(
            (model) => model.provider === rule.provider_id && model.id === rule.provider_id,
          ) ?? create_provider_model(rule, rule.provider_id, config["app_language"]),
      );
    this.apply_model_settings(
      config,
      [...presets, ...custom],
      selection,
      true,
      this.catalog.read(),
    );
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
          this.load_setting_with_models(true, catalog);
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
    const { models } = this.load_setting_with_models(true);
    return this.build_snapshot_response(models);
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
    const config_id = String(request["model_id"] ?? "");
    const patch_value = request["patch"];
    if (!is_json_record(patch_value)) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const { config, models } = this.load_setting_with_models(false);
    const { index, model } = this.find_model_or_raise(models, config_id);
    models[index] = this.apply_patch(model, patch_value);
    return this.persist_config_and_build_snapshot(config, models);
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
    const config_id = typeof value === "string" ? value.trim() : null;
    const { config, models } = this.load_setting_with_models(false);
    if (config_id !== null) {
      const { index, model } = this.find_model_or_raise(models, config_id);
      if (has_level && is_model_thinking_level(level)) {
        const capability = resolve_model_capability(
          model,
          this.catalog.read(),
          this.providers,
          this.acp,
        );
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
      selection[target] = config_id;
    else if (config_id !== null) selection[target] = config_id;
    config["model_selection"] = selection;
    this.persist_config(config, models);
    return this.build_selection_snapshot(config, models);
  }

  /**
   * 新增自定义模型，避免调用方复制默认字段补齐规则
   */
  public add_model(request: JsonRecord): ModelPageSnapshotResponse {
    const provider = this.providers.get(request["provider"]);
    if (!provider || provider.preset)
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "provider" },
      });
    const { config, models } = this.load_setting_with_models(false);
    const model = create_provider_model(provider, crypto.randomUUID(), config["app_language"]);
    models.push(this.normalize_model(model));
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 复制模型配置，一次保存副本身份和名称。 */
  public copy_model(request: JsonRecord): ModelCopyResponse {
    const config_id = request["model_id"];
    if (typeof config_id !== "string" || config_id.trim() === "") {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "model_id" },
      });
    }
    const { config, models } = this.load_setting_with_models(false);
    const { model: source } = this.find_model_or_raise(models, config_id);
    if (this.providers.resolve(source.provider).preset) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "provider" },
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
    // 持久化时整体替换字段，副本保留原供应商与协议。
    const copy = {
      ...source,
      id: crypto.randomUUID(),
      name,
    };
    models.push(copy);
    return {
      ...this.persist_config_and_build_snapshot(config, models),
      copied_model_id: copy.id, // 让消费方按身份定位结果，展示顺序只负责排列。
    };
  }

  /**
   * 删除模型并为所有引用该模型的用途重选，防止配置留下悬空引用
   */
  public delete_model(request: JsonRecord): ModelPageSnapshotResponse {
    const config_id = String(request["model_id"] ?? "");
    const { config, models } = this.load_setting_with_models(false);
    const { index, model } = this.find_model_or_raise(models, config_id);
    const fallback = models.find(
      (item) => item.id !== config_id && !this.providers.resolve(item.provider).preset,
    );
    if (this.providers.resolve(model.provider).preset || fallback === undefined)
      throw new AppErrors.AppError("request.validation_failed");
    models.splice(index, 1);
    const selection = normalize_model_selection(config["model_selection"]);
    for (const usage of MODEL_USAGES) {
      if (selection[usage] === config_id) {
        selection[usage] = fallback.id;
      }
    }
    config["model_selection"] = selection;
    return this.persist_config_and_build_snapshot(config, models);
  }

  /**
   * 用内置预设重置模型，保留固定配置身份
   */
  public reset_preset_model(request: JsonRecord): ModelPageSnapshotResponse {
    const config_id = String(request["model_id"] ?? "");
    const { config, models } = this.load_setting_with_models(false);
    const { index, model } = this.find_model_or_raise(models, config_id);
    if (!this.providers.resolve(model.provider).preset)
      throw new AppErrors.AppError("request.validation_failed");
    models[index] = this.normalize_model(
      create_provider_model(
        this.providers.resolve(model.provider),
        model.id,
        config["app_language"],
      ),
    );
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 手动退出才重置预设；刷新失效只由认证服务清除凭据。 */
  public async logout_chatgpt(): Promise<ChatGPTLogoutResponse> {
    if (!this.auth) throw new AppErrors.AppError("runtime.internal_invariant");
    return this.auth.logout((snapshot) => ({
      snapshot,
      models: this.reset_preset_model({ model_id: "chatgpt" }).snapshot,
    }));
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
    const { config, models } = this.load_setting_with_models(false);
    const { model: first } = this.find_model_or_raise(models, first_id);
    if (this.providers.resolve(first.provider).preset)
      throw new AppErrors.AppError("request.validation_failed");
    const group = models.filter((model) => !this.providers.resolve(model.provider).preset);
    const by_id = new Map(group.map((model) => [model.id, model]));
    if (group.length !== ordered_ids.length) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    // 按请求顺序消费同组 ID，每个 ID 只能用一次。固定预设始终排在自定义模型之前。
    const reordered = models.filter((model) => this.providers.resolve(model.provider).preset);
    for (const id of ordered_ids) {
      const model = by_id.get(id);
      if (model === undefined) throw new AppErrors.AppError("request.validation_failed");
      reordered.push(model);
      by_id.delete(id);
    }
    return this.persist_config_and_build_snapshot(config, reordered);
  }

  /**
   * Vertex 生成权限不能证明目录权限，因此 API Key 使用已有目录候选。
   */
  public async list_available_models(request: JsonRecord): Promise<ModelListResult> {
    const { models } = this.load_setting_with_models(false);
    const { model } = this.find_model_or_raise(models, String(request["model_id"] ?? ""));
    const endpoint = resolve_model_endpoint(
      model.api_url,
      model.protocol,
      model.model_id,
      this.providers.resolve(model.provider).urls[model.protocol],
    );
    if (model.protocol === "antigravity-acp") {
      if (!this.acp) throw new AppErrors.AppError("runtime.internal_invariant");
      return { models: await this.acp.list_models() };
    }
    const candidates =
      model.protocol === "google-vertex"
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

  /** 配置副本在派发前固定，设置变更只影响后续请求。 */
  private async execute_model_test(
    config: JsonRecord,
    model: ModelConfig,
    signal: AbortSignal,
  ): Promise<ModelTestResponse> {
    const access = get_model_access(model);
    const auth_session = access === "chatgpt" ? this.auth?.bind() : undefined;
    signal.throwIfAborted();
    const app_language = config["app_language"];
    const messages = this.build_model_test_messages(model.protocol);
    this.log_manager?.info(this.format_model_test_messages_for_log(messages), { source: "model" });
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
    const failure = this.build_model_test_failure(result, config);
    if (failure === null) {
      this.log_model_test_success(app_language, result, response_time_ms);
    } else {
      this.log_model_test_failure(app_language, failure);
    }
    return {
      success: failure === null,
      result_msg: failure?.reason ?? this.t(app_language, "app.log.all_succeeded"),
      input_tokens: result.input_tokens,
      reasoning_tokens: result.reasoning_tokens,
      output_tokens: result.output_tokens,
      response_time_ms,
      error_reason: failure?.reason ?? "",
    };
  }
  /**
   * 模型测试提示词保持旧入口语义，Sakura 继续走纯文本翻译请求
   */
  private build_model_test_messages(protocol: ModelProtocol): LLMTextMessage[] {
    if (protocol === "sakura") {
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
   * 保存配置后立即重建快照，保证响应反映持久化结果
   */
  private persist_config_and_build_snapshot(
    config: MutableJsonRecord,
    models: ModelConfig[],
  ): ModelPageSnapshotResponse {
    this.persist_config(config, models);
    return this.build_snapshot_response(models);
  }

  /** 保存同一次操作的模型和选择，删除后的失效子用途恢复为跟随主控。 */
  private persist_config(config: MutableJsonRecord, models: ModelConfig[]): void {
    config["models"] = models;
    config["model_selection"] = this.normalize_selection_for_models(
      config["model_selection"],
      models,
    );
    this.app_setting_service.save_setting(config);
  }

  /** 读取当前配置，目录刷新和编辑操作在各自的写入时机应用校正。 */
  private load_setting_with_models(persist_changes: boolean, catalog = this.catalog.read()) {
    const config = this.app_setting_service.read_setting();
    const models = read_config_model_records(config).map((record) =>
      Model.from_json(record, "", this.providers.resolve(record["provider"])).to_json(),
    );
    return this.apply_model_settings(
      config,
      models,
      config["model_selection"],
      persist_changes,
      catalog,
    );
  }

  /** 模型与用途选择同时校正，编辑操作推迟到提交时写入。 */
  private apply_model_settings(
    config: MutableJsonRecord,
    records: ModelConfig[],
    selection: unknown,
    persist_changes: boolean,
    catalog: PiModelIndex,
  ) {
    const locale = resolve_app_locale(config["app_language"]);
    const models = records.map((model) => {
      const rule = this.providers.resolve(model.provider);
      const normalized = this.normalize_model(model, catalog);
      if (rule.preset) normalized.name = get_provider_display_name(rule, locale);
      return normalized;
    });
    const model_selection = this.normalize_selection_for_models(selection, models);
    const updated: MutableJsonRecord = { ...config, models, model_selection };
    if (
      persist_changes &&
      (!isDeepStrictEqual(config["models"], models) ||
        !isDeepStrictEqual(config["model_selection"], model_selection))
    ) {
      this.app_setting_service.save_setting(updated);
    }
    return { config: updated, models };
  }

  /** 持久化前按当前能力目录修正思考等级与 Agent 容量。 */
  private normalize_model(normalized: ModelConfig, catalog = this.catalog.read()): ModelConfig {
    const capability = resolve_model_capability(normalized, catalog, this.providers, this.acp);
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

  /** 合并模型的可编辑字段，再按供应商规则生成可保存的配置。 */
  private apply_patch(model: ModelConfig, patch: JsonRecord): ModelConfig {
    const rule = this.providers.resolve(model.provider);
    const result: JsonRecord = { ...model };
    for (const [key, value] of Object.entries(patch)) {
      switch (key) {
        case "protocol":
          if (!supports_provider_protocol(rule, value))
            throw new AppErrors.AppError("request.validation_failed", {
              public_details: { field: key },
            });
          result[key] = value;
          // 切换协议时仅跟随供应商默认地址，用户指定的地址优先。
          if (
            !Object.hasOwn(patch, "api_url") &&
            (!model.api_url || model.api_url === rule.urls[model.protocol])
          )
            result["api_url"] = rule.urls[value] ?? "";
          break;
        case "name":
        case "api_url":
        case "api_key":
        case "model_id":
          if (
            (key === "name" && rule.preset && value !== model.name) ||
            ((key === "api_key" || key === "api_url") && get_model_access(model) !== "api_key") ||
            (key === "api_key" && /[\r\n]/u.test(String(value).trim()))
          )
            throw new AppErrors.AppError("request.validation_failed", {
              public_details: { field: key },
            });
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
      read_model_request_snapshot(result, { user_agent: "", session_id: "" }, rule);
    return this.normalize_model(Model.from_json(result, model.id, rule).to_json());
  }

  /**
   * 查找模型位置并给出业务错误，避免静默错写
   */
  private find_model_or_raise(
    models: readonly ModelConfig[],
    config_id: string,
  ): { index: number; model: ModelConfig } {
    const index = models.findIndex((model) => model.id === config_id);
    const model = models[index];
    if (model === undefined) {
      throw new AppErrors.AppError("model.not_found");
    }
    return { index, model };
  }

  /** 只保留仍存在的模型 ID，失效用途统一回退排序后的首项。 */
  private normalize_selection_for_models(
    value: unknown,
    models: readonly ModelConfig[],
  ): ModelSelection {
    const selection = normalize_model_selection(value);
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
  private build_snapshot_response(models: readonly ModelConfig[]): ModelPageSnapshotResponse {
    const catalog = this.catalog.read();
    return {
      snapshot: {
        models: models.map((model) => ({
          ...structuredClone(model),
          group: get_provider_group(this.providers.resolve(model.provider)),
          available_thinking_levels: [
            ...resolve_model_capability(model, catalog, this.providers, this.acp)
              .available_thinking_levels,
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
        const capability = resolve_model_capability(model, catalog, this.providers, this.acp);
        return {
          id: model.id,
          group: get_provider_group(this.providers.resolve(model.provider)),
          name: model.name,
          agent_limits: capability.agent_limits,
          thinking_level: model.thinking.level,
          available_thinking_levels: [...capability.available_thinking_levels],
        };
      }),
    };
  }
}
