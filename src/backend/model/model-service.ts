import {
  SEARCH_PROVIDERS,
  is_search_provider_id,
  valid_search_key,
  normalize_search_models,
  type SearchModelConfig,
  type SearchProviderId,
} from "../../domain/search";
import { NO_KEY_REQUIRED, type ProviderIconSnapshot } from "../../domain/model-provider";
import type { ChatGPTLogoutResponse } from "../../shared/model-auth";
import { migrate_model_settings } from "../migration/model-settings-migration";
import type { AcpService } from "../acp/acp-service";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { LogManager } from "../log/log-manager";
import { AppSettingService } from "../app/app-setting-service";
import { list_available_models } from "../llm/provider-model-list";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import {
  adjust_model_thinking_level,
  resolve_model_capability,
  type ModelProviderCatalogReader,
  type ResolvedModelCapability,
} from "../llm/model-capability";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import type { PiModelIndex } from "../llm/pi-model-index";
import type { LLMClientPort } from "../llm/llm-types";
import { validate_chatgpt_model_patch } from "../llm/llm-request";
import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  MODEL_GROUPS,
  get_provider_display_name,
  supports_provider_protocol,
  AGENT_FUNCTION_USAGES,
  create_provider_model,
  normalize_model_config,
  is_model_thinking_level,
  get_model_access,
  normalize_model_selection,
  type ModelConfig,
  type ModelSelection,
} from "../../domain/model";
import { is_json_record, type JsonRecord, type MutableJsonRecord } from "../../domain/json";
import { ModelTest } from "./model-test";
import { read_config_model_records } from "./model-config-resolver";
import { resolve_app_locale } from "../../domain/app-language";
import * as AppErrors from "../../shared/error";
import type { GlobalOperationGate } from "../runtime-operation-gate";
import type { ModelSelectionProvider, ModelSelectionSnapshot } from "../../shared/model-selection";
import type { ModelListResult } from "../../shared/model-catalog";
import type { ModelPageSnapshotResponse, ModelTestResponse } from "../../shared/model-page";
import { is_default_provider_api_url, resolve_model_endpoint } from "../../domain/model-endpoint";

type ModelSettings = MutableJsonRecord & {
  model_selection: ModelSelection;
  search_models: SearchModelConfig[];
};
type ModelEntry = { model: ModelConfig; capability: ResolvedModelCapability }; // 本次读写内复用同一份目录能力。

// 用户模型组为空时，按此顺序预装可用的供应商。
const INITIAL_LLM_PROVIDER_IDS = ["openai", "anthropic", "google", "deepseek"] as const;
const DEFAULT_INITIAL_LLM_PROVIDER_ID: (typeof INITIAL_LLM_PROVIDER_IDS)[number] = "deepseek";

// Agent 容量是原子数值对，不接受领域协议外的嵌套字段。
const MODEL_AGENT_PATCH_KEYS = new Set(["context_window", "max_output_tokens"]);

/** 管理模型设置和用途选择，各任务在启动时固定自己的配置。 */
export class ModelService {
  private readonly model_test: ModelTest;
  /** 接口测试与配置服务共用应用运行租约和账户。 */
  public constructor(
    private readonly app_setting_service: AppSettingService,
    llm_client: LLMClientPort,
    private readonly runtime_gate: GlobalOperationGate,
    private readonly catalog: PiModelCatalogReader,
    private readonly providers: ModelProviderCatalogReader & {
      get_search_icon(id: SearchProviderId): ProviderIconSnapshot | null;
    },
    private readonly log_manager?: Pick<LogManager, "info" | "warning">,
    private readonly auth?: ChatGPTAuthService,
    private readonly acp?: Pick<AcpService, "list_models" | "get_cached_model_capability">,
  ) {
    this.model_test = new ModelTest(llm_client, runtime_gate, log_manager, auth);
  }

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
    const by_group = Object.groupBy(
      models,
      (model) => this.providers.resolve(model.provider).group,
    );
    // 已保存的预设沿用用户顺序，目录只决定新增预设的追加顺序。
    const presets = (by_group.llm_preset ?? []).filter((model) => model.id === model.provider);
    by_group.llm_preset = presets;
    const saved_ids = new Set(presets.map((model) => model.id));
    for (const rule of this.providers.list()) {
      if (rule.group === "llm_preset" && !saved_ids.has(rule.provider_id))
        presets.push(create_provider_model(rule, rule.provider_id, config["app_language"]));
    }
    if (!by_group.llm_user) {
      const initial = INITIAL_LLM_PROVIDER_IDS.flatMap((id) => {
        const rule = this.providers.get(id);
        return rule?.group === "llm_user" ? [rule] : [];
      });
      if (!initial.length) initial.push(this.providers.resolve(DEFAULT_CUSTOM_PROVIDER_ID));
      by_group.llm_user = initial.map((rule) =>
        create_provider_model(rule, crypto.randomUUID(), config["app_language"]),
      );
      // 用户模型都是新建的，原主控只有指向预设时才仍然有效。
      if (!presets.some((model) => model.id === selection.agent)) {
        const preferred = by_group.llm_user.find(
          (model) => model.provider === DEFAULT_INITIAL_LLM_PROVIDER_ID,
        );
        if (preferred) selection.agent = preferred.id;
      }
    }
    this.apply_model_settings(
      config,
      MODEL_GROUPS.flatMap((group) => by_group[group] ?? []),
      selection,
      true,
      this.catalog.read(),
    );
  }

  /** 在生命周期队列中同步校正模型配置并发布新目录。 */
  public async apply_catalog(
    catalog: PiModelIndex,
    commit: () => void,
    signal: AbortSignal,
    publish: () => void,
  ): Promise<void> {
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
  }

  /**
   * 读取模型页完整快照，供 UI 一次性恢复配置与用途状态
   */
  public get_snapshot(): ModelPageSnapshotResponse {
    const { config, models } = this.load_setting_with_models();
    return this.build_snapshot_response(config, models);
  }

  /** 读取任务入口直接控制所需的非敏感模型摘要。 */
  public get_selection_snapshot(): ModelSelectionSnapshot {
    const { config, models } = this.load_setting_with_models();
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
    const { config, models } = this.load_setting_with_models();
    const { index, model } = this.find_model_or_raise(models, config_id);
    models[index] = this.apply_patch(model, patch_value);
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 模型选择和显式等级在同一配置副本中校验，并由唯一出口保存一次。 */
  public select_model(request: JsonRecord): ModelSelectionSnapshot {
    const target = request["target"];
    if (target === "agent_search") {
      const id = request["model_id"];
      if (!is_search_provider_id(id) || Object.hasOwn(request, "thinking_level"))
        throw new AppErrors.AppError("request.validation_failed");
      const { config, models } = this.load_setting_with_models();
      config.model_selection.agent_search = id;
      this.app_setting_service.save_setting(config);
      return this.build_selection_snapshot(config, models);
    }
    if (target !== "agent" && target !== "agent_batch_translation" && target !== "agent_media") {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "target" },
      });
    }
    const value = request["model_id"];
    if (
      !(value === null && target !== "agent") &&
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
    const { config, models } = this.load_setting_with_models();
    if (config_id !== null) {
      const { index, model, capability } = this.find_model_or_raise(models, config_id);
      if (has_level && is_model_thinking_level(level)) {
        if (!capability.available_thinking_levels.includes(level)) {
          throw new AppErrors.AppError("request.validation_failed", {
            public_details: { field: "thinking_level" },
          });
        }
        models[index] = { model: { ...model, thinking: { level } }, capability };
      }
    }
    const selection = config.model_selection;
    if (config_id !== null) selection[target] = config_id;
    else if (target !== "agent") selection[target] = null;
    this.app_setting_service.save_setting({ ...config, models: models.map(({ model }) => model) });
    return this.build_selection_snapshot(config, models);
  }

  /**
   * 新增自定义模型，避免调用方复制默认字段补齐规则
   */
  public add_model(request: JsonRecord): ModelPageSnapshotResponse {
    const provider = this.providers.get(request["provider"]);
    if (!provider || provider.group === "llm_preset")
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "provider" },
      });
    const { config, models } = this.load_setting_with_models();
    const model = create_provider_model(provider, crypto.randomUUID(), config["app_language"]);
    models.push(this.normalize_model(model));
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 复制模型配置，并把副本保存到源模型后一位。 */
  public copy_model(request: JsonRecord): ModelPageSnapshotResponse {
    const config_id = request["model_id"];
    if (typeof config_id !== "string" || config_id.trim() === "") {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "model_id" },
      });
    }
    const { config, models } = this.load_setting_with_models();
    const { index, model: source, capability } = this.find_model_or_raise(models, config_id);
    if (this.providers.resolve(source.provider).group === "llm_preset") {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "provider" },
      });
    }
    const existing_names = new Set(models.map(({ model }) => model.name));
    let suffix = 2;
    let name = `${source.name}_${suffix}`;
    while (existing_names.has(name)) name = `${source.name}_${++suffix}`;
    // 深拷贝嵌套设置，避免源模型与副本共享可变引用。
    const copy = {
      ...structuredClone(source),
      id: crypto.randomUUID(),
      name,
    };
    models.splice(index + 1, 0, { model: copy, capability });
    return this.persist_config_and_build_snapshot(config, models);
  }

  /**
   * 删除模型并为所有引用该模型的用途重选，防止配置留下悬空引用
   */
  public delete_model(request: JsonRecord): ModelPageSnapshotResponse {
    const config_id = String(request["model_id"] ?? "");
    const { config, models } = this.load_setting_with_models();
    const { index, model } = this.find_model_or_raise(models, config_id);
    const group = this.providers.resolve(model.provider).group;
    if (group === "llm_preset") throw new AppErrors.AppError("request.validation_failed");
    const fallback = models.find(
      ({ model: item }) =>
        item.id !== config_id && this.providers.resolve(item.provider).group === "llm_user",
    );
    if (group === "llm_user" && !fallback)
      throw new AppErrors.AppError("request.validation_failed");
    models.splice(index, 1);
    const selection = config.model_selection;
    if (selection.agent === config_id) selection.agent = fallback?.model.id ?? "";
    for (const usage of AGENT_FUNCTION_USAGES) {
      if (selection[usage] === config_id) selection[usage] = null;
    }
    return this.persist_config_and_build_snapshot(config, models);
  }

  /**
   * 用内置预设重置模型，保留固定配置身份
   */
  public reset_preset_model(request: JsonRecord): ModelPageSnapshotResponse {
    const config_id = String(request["model_id"] ?? "");
    const { config, models } = this.load_setting_with_models();
    const { index, model } = this.find_model_or_raise(models, config_id);
    const rule = this.providers.resolve(model.provider);
    if (rule.group !== "llm_preset") throw new AppErrors.AppError("request.validation_failed");
    models[index] = this.normalize_model(
      create_provider_model(rule, model.id, config["app_language"]),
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

  /** 请求须完整覆盖首个模型所在分组，校验通过后一次保存。 */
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
    const { config, models } = this.load_setting_with_models();
    const { model: first } = this.find_model_or_raise(models, first_id);
    const group = this.providers.resolve(first.provider).group;
    const by_group = Object.groupBy(
      models,
      ({ model }) => this.providers.resolve(model.provider).group,
    );
    const members = by_group[group]!;
    if (members.length !== ordered_ids.length)
      throw new AppErrors.AppError("request.validation_failed");
    const remaining = new Map(members.map((entry) => [entry.model.id, entry]));
    by_group[group] = ordered_ids.map((id) => {
      const entry = remaining.get(id);
      if (!entry) throw new AppErrors.AppError("request.validation_failed");
      remaining.delete(id); // 再次遇到同一 ID 即判定为重复。
      return entry;
    });
    const reordered = MODEL_GROUPS.flatMap((key) => by_group[key] ?? []);
    return this.persist_config_and_build_snapshot(config, reordered);
  }

  /**
   * Vertex 生成权限不能证明目录权限，因此 API Key 使用已有目录候选。
   */
  public async list_available_models(request: JsonRecord): Promise<ModelListResult> {
    const { model } = this.read_model(request);
    if (model.protocol === "antigravity-acp") {
      if (!this.acp) throw new AppErrors.AppError("runtime.internal_invariant");
      return { models: await this.acp.list_models() };
    }
    if (model.protocol === "google-vertex") {
      const candidates = this.catalog
        .read()
        .models.filter(
          (entry) =>
            entry.api === "google-vertex" &&
            (entry.input === undefined || entry.input.includes("text")),
        );
      const models = new Map(
        candidates.map((entry) => [entry.id, { id: entry.id, name: entry.name ?? entry.id }]),
      );
      return {
        models: [...models.values()].sort((left, right) => left.id.localeCompare(right.id)),
      };
    }
    const endpoint = resolve_model_endpoint(
      model.api_url,
      model.protocol,
      model.model_id,
      this.providers.resolve(model.provider).urls[model.protocol],
    );
    return { models: await list_available_models(model, endpoint.base_url, this.auth) };
  }

  /** 按当前目录校正配置后测试所选模型。 */
  public async test_model(request: JsonRecord): Promise<ModelTestResponse> {
    const { config, model } = this.read_model(request);
    return this.model_test.run(config, this.normalize_model(model).model);
  }

  /** 在本次配置副本中查找，修改到提交时才生效。 */
  private find_search_model(models: readonly SearchModelConfig[], id: unknown) {
    const entry = models.find((item) => item.id === id);
    if (!entry) throw new AppErrors.AppError("request.validation_failed");
    return entry;
  }

  /** 搜索供应商仅允许编辑独立密钥。 */
  public update_search_model(request: JsonRecord) {
    const patch = request["patch"];
    if (
      !is_json_record(patch) ||
      Object.keys(patch).length !== 1 ||
      !valid_search_key(patch["api_key"])
    )
      throw new AppErrors.AppError("request.validation_failed");
    const { config, models } = this.load_setting_with_models();
    const entry = this.find_search_model(config.search_models, request["id"]);
    entry.api_key = patch["api_key"].trim();
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 重置密钥并保留供应商的选择和顺序。 */
  public reset_search_model(request: JsonRecord) {
    const { config, models } = this.load_setting_with_models();
    const entry = this.find_search_model(config.search_models, request["id"]);
    entry.api_key = NO_KEY_REQUIRED;
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 排序须完整覆盖现有条目；移除已消费的 ID 同时检出重复。 */
  public reorder_search_models(request: JsonRecord) {
    const { config, models } = this.load_setting_with_models();
    const remaining = new Map(config.search_models.map((item) => [item.id, item]));
    const ids = request["ordered_ids"];
    if (!Array.isArray(ids) || ids.length !== remaining.size)
      throw new AppErrors.AppError("request.validation_failed");
    config.search_models = ids.map((id) => {
      const entry = is_search_provider_id(id) ? remaining.get(id) : undefined;
      if (!entry) throw new AppErrors.AppError("request.validation_failed");
      remaining.delete(entry.id);
      return entry;
    });
    return this.persist_config_and_build_snapshot(config, models);
  }

  /** 测试读取已保存的搜索凭据，无需解析 LLM 能力。 */
  public test_search_model(request: JsonRecord) {
    const config = this.app_setting_service.read_setting();
    const entry = this.find_search_model(
      normalize_search_models(config["search_models"]),
      request["id"],
    );
    return this.model_test.run_search(config, entry);
  }

  /** 服务关闭时回收模型测试占用的资源。 */
  public dispose(): Promise<void> {
    return this.model_test.dispose();
  }

  /** 列表和测试请求只解析选定的模型。 */
  private read_model(request: JsonRecord) {
    const config = this.app_setting_service.read_setting();
    const config_id = String(request["model_id"] ?? "");
    const record = read_config_model_records(config).find(
      (item) => String(item["id"] ?? "") === config_id,
    );
    if (!record) throw new AppErrors.AppError("model.not_found");
    const model = normalize_model_config(record, "", this.providers.resolve(record["provider"]));
    return { config, model };
  }

  /**
   * 保存编辑结果后返回独立的管理快照。
   */
  private persist_config_and_build_snapshot(
    config: ModelSettings,
    models: ModelEntry[],
  ): ModelPageSnapshotResponse {
    // 设置服务缓存嵌套配置，不能与返回的管理快照共享可变对象。
    this.app_setting_service.save_setting({
      ...config,
      models: structuredClone(models.map(({ model }) => model)),
    });
    return this.build_snapshot_response(config, models);
  }

  /** 读取当前配置，目录刷新和编辑操作在各自的写入时机应用校正。 */
  private load_setting_with_models(persist_changes = false, catalog = this.catalog.read()) {
    const config = this.app_setting_service.read_setting();
    const models = read_config_model_records(config).map((record) =>
      normalize_model_config(record, "", this.providers.resolve(record["provider"])),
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
      if (rule.group === "llm_preset")
        normalized.model.name = get_provider_display_name(rule, locale);
      return normalized;
    });
    const model_selection = this.normalize_selection_for_models(selection, models);
    const search_models = normalize_search_models(config["search_models"]);
    const updated: ModelSettings = { ...config, model_selection, search_models };
    if (persist_changes) {
      const configs = models.map(({ model }) => model);
      if (
        !isDeepStrictEqual(config["models"], configs) ||
        !isDeepStrictEqual(config["model_selection"], model_selection)
      )
        this.app_setting_service.save_setting({ ...updated, models: configs });
    }
    return { config: updated, models };
  }

  /** 持久化前按当前能力目录修正思考等级与 Agent 容量。 */
  private normalize_model(normalized: ModelConfig, catalog = this.catalog.read()): ModelEntry {
    const capability = resolve_model_capability(normalized, catalog, this.providers, this.acp);
    const thinking_level = adjust_model_thinking_level(
      normalized.thinking.level,
      capability.available_thinking_levels,
    );
    return {
      model: { ...normalized, agent: capability.agent_config, thinking: { level: thinking_level } },
      capability,
    };
  }

  /** 合并模型的可编辑字段，再按供应商规则生成可保存的配置。 */
  private apply_patch(model: ModelConfig, patch: JsonRecord): ModelEntry {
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
          if (
            value !== model.protocol &&
            !Object.hasOwn(patch, "api_url") &&
            is_default_provider_api_url(model.api_url, model.protocol, rule.urls[model.protocol])
          )
            result["api_url"] = rule.urls[value] ?? "";
          break;
        case "name":
        case "api_url":
        case "api_key":
        case "model_id": {
          const text = String(value ?? "");
          if (
            ((key === "name" || key === "model_id") && !text.trim()) ||
            (key === "name" && rule.group === "llm_preset" && value !== model.name) ||
            ((key === "api_key" || key === "api_url") && get_model_access(model) !== "api_key") ||
            (key === "api_key" && (/[\r\n]/u.test(text) || !text.trim()))
          )
            throw new AppErrors.AppError("request.validation_failed", {
              public_details: { field: key },
            });
          result[key] = key === "api_url" ? text : text.trim();
          break;
        }
        case "agent":
        case "thinking":
        case "threshold":
        case "generation":
        case "request":
          if (
            !is_json_record(value) ||
            (key === "thinking" &&
              Object.hasOwn(value, "level") &&
              !is_model_thinking_level(value["level"])) ||
            (key === "agent" &&
              (model.protocol === "antigravity-acp" ||
                Object.keys(value).some((field) => !MODEL_AGENT_PATCH_KEYS.has(field))))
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
    const normalized = normalize_model_config(result, model.id, rule);
    if (get_model_access(model) === "chatgpt") {
      const { request, generation } = normalized;
      const invalid = validate_chatgpt_model_patch(
        generation,
        request.extra_headers_custom_enable ? request.extra_headers : {},
      );
      if (invalid)
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { field: invalid.field },
        });
    }
    return this.normalize_model(normalized);
  }

  /**
   * 查找模型位置并给出业务错误，避免静默错写
   */
  private find_model_or_raise(
    models: readonly ModelEntry[],
    config_id: string,
  ): ModelEntry & { index: number } {
    const index = models.findIndex(({ model }) => model.id === config_id);
    const entry = models[index];
    if (entry === undefined) {
      throw new AppErrors.AppError("model.not_found");
    }
    return { index, ...entry };
  }

  /** 只保留仍存在的模型 ID，主控失效回退首项，可跟随用途回退 null。 */
  private normalize_selection_for_models(
    value: unknown,
    models: readonly ModelEntry[],
  ): ModelSelection {
    const selection = normalize_model_selection(value);
    const available_ids = new Set(models.map(({ model }) => model.id));
    const fallback_id = models[0]?.model.id ?? "";
    if (!available_ids.has(selection.agent)) selection.agent = fallback_id;
    for (const usage of AGENT_FUNCTION_USAGES) {
      if (selection[usage] !== null && !available_ids.has(selection[usage]))
        selection[usage] = null;
    }
    return selection;
  }

  /** 模型条目属于本次读取，写入设置缓存时另行复制。 */
  private build_snapshot_response(
    config: ModelSettings,
    models: readonly ModelEntry[],
  ): ModelPageSnapshotResponse {
    return {
      snapshot: {
        model_selection: { ...config.model_selection },
        search_models: config.search_models.map((item) => ({
          ...item,
          ...SEARCH_PROVIDERS[item.id],
          icon: this.providers.get_search_icon(item.id),
        })),
        models: models.map(({ model, capability }) => ({
          ...model,
          group: this.providers.resolve(model.provider).group,
          agent_limits: capability.agent_limits,
          available_thinking_levels: [...capability.available_thinking_levels],
        })),
      },
    };
  }

  /** 生成任务入口需要的窄快照，只公开模型选择与直接控制所需的非敏感配置。 */
  private build_selection_snapshot(
    config: ModelSettings,
    models: readonly ModelEntry[],
  ): ModelSelectionSnapshot {
    const providers = new Map<string, ModelSelectionProvider>();
    const options = models.map(({ model, capability }) => {
      const provider = this.providers.resolve(model.provider);
      providers.set(provider.provider_id, {
        provider_id: provider.provider_id,
        icon: provider.icon,
      });
      return {
        id: model.id,
        provider: provider.provider_id,
        group: provider.group,
        name: model.name,
        agent_limits: capability.agent_limits,
        thinking_level: model.thinking.level,
        available_thinking_levels: [...capability.available_thinking_levels],
      };
    });
    return {
      model_selection: { ...config.model_selection },
      search_models: config.search_models.map(({ id }) => ({
        id,
        name: SEARCH_PROVIDERS[id].name,
        icon: this.providers.get_search_icon(id),
      })),
      models: options,
      providers: [...providers.values()],
    };
  }
}
