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
import { validate_chatgpt_generation, validate_chatgpt_headers } from "../llm/llm-request";
import {
  AGENT_FUNCTION_USAGES,
  DEFAULT_CUSTOM_PROVIDER_ID,
  LLM_SELECTION_TARGETS,
  MODEL_GROUPS,
  build_runtime_model_config,
  create_provider_config,
  create_provider_model_entry,
  get_provider_display_name,
  is_model_speed_level,
  is_model_thinking_level,
  is_provider_suspended,
  normalize_model_selection,
  normalize_model_speed_level,
  normalize_provider_config,
  normalize_provider_model_config,
  supports_provider_protocol,
  type LlmSelectionTarget,
  type ModelSelection,
  type ModelThinkingLevel,
  type ProviderCatalogEntry,
  type ProviderConfig,
  type ProviderModelConfig,
} from "../../domain/model";
import { is_json_record, type JsonRecord, type MutableJsonRecord } from "../../domain/json";
import { ModelTest } from "./model-test";
import { read_config_provider_records } from "./model-config-resolver";
import { resolve_app_locale } from "../../domain/app-language";
import * as AppErrors from "../../shared/error";
import type { GlobalOperationGate } from "../runtime-operation-gate";
import type {
  ModelSelectionOption,
  ModelSelectionProvider,
  ModelSelectionSnapshot,
} from "../../shared/model-selection";
import type { ModelListResult } from "../../shared/model-catalog";
import type { ModelPageSnapshotResponse, ModelTestResponse } from "../../shared/model-page";
import { is_default_provider_api_url, resolve_model_endpoint } from "../../domain/model-endpoint";

/** 经归一化后的设置副本，保证模型选择与搜索配置已就绪。 */
type ModelSettings = MutableJsonRecord & {
  model_selection: ModelSelection;
  search_models: SearchModelConfig[];
};

/** 归一化后的单模型配置及其能力解析结果。 */
type NormalizedProviderModel = {
  model: ProviderModelConfig;
  capability: ResolvedModelCapability;
};

/** 仅保存供应商连接元数据与归一化子模型列表，避免 `provider.models` 双数据源同步。 */
type NormalizedProvider = {
  provider: Omit<ProviderConfig, "models">;
  rule: ProviderCatalogEntry;
  models: NormalizedProviderModel[];
};

const INITIAL_LLM_PROVIDER_IDS = ["openai", "anthropic", "google", "deepseek"] as const; // 用户供应商组为空时的预装顺序
const DEFAULT_INITIAL_LLM_PROVIDER_ID: (typeof INITIAL_LLM_PROVIDER_IDS)[number] = "deepseek"; // 冷启动默认选中的主控供应商

// 单模型请求补丁接受速度等级、自定义请求头与自定义请求体。
const MODEL_REQUEST_PATCH_KEYS = new Set([
  "speed_level",
  "extra_headers",
  "extra_headers_custom_enable",
  "extra_body",
  "extra_body_custom_enable",
]);

/** 统一抛出带可选字段定位的请求校验异常。 */
function fail_validation(field?: string): never {
  throw field === undefined
    ? new AppErrors.AppError("request.validation_failed")
    : new AppErrors.AppError("request.validation_failed", { public_details: { field } });
}

/** 被删除或重置的模型集合失效后，按统一口径修复主控与可跟随功能槽。 */
function repair_selection_after_removal(
  selection: ModelSelection,
  removed_ids: ReadonlySet<string>,
  fallback_agent_id: string,
): void {
  if (removed_ids.has(selection.agent)) {
    selection.agent = fallback_agent_id;
  }
  for (const usage of AGENT_FUNCTION_USAGES) {
    if (selection[usage] !== null && removed_ids.has(selection[usage])) {
      selection[usage] = null;
    }
  }
}

/** 管理供应商、模型与用途选择，各任务在启动时通过唯一解析器固定不可变快照。 */
export class ModelService {
  private readonly model_test: ModelTest; // 单实例模型与搜索连通测试执行器
  private startup_reset_usages: LlmSelectionTarget[] = []; // 本次启动因供应商暂下架被重置的用途槽，仅驻留内存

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

  /** 后端启动时先完成配置迁移与默认补齐，CLI 与 Agent 可直接读取同一份设置。 */
  public initialize_settings(): void {
    const config = this.app_setting_service.read_setting();
    const { providers, selection } = migrate_model_settings(
      config["providers"],
      config["models"],
      config["model_selection"],
      () => crypto.randomUUID(),
      config["app_language"],
      this.providers,
    );
    const by_group = Object.groupBy(
      providers,
      (provider) => this.providers.resolve(provider.provider).group,
    );
    // 已保存的预设沿用用户顺序，目录只决定新增预设的追加顺序。
    const presets = by_group.llm_preset ?? [];
    by_group.llm_preset = presets;
    const saved_preset_ids = new Set(presets.map((provider) => provider.id));
    for (const rule of this.providers.list()) {
      if (rule.group === "llm_preset" && !saved_preset_ids.has(rule.provider_id)) {
        presets.push(
          create_provider_config(
            rule,
            rule.provider_id,
            crypto.randomUUID(),
            config["app_language"],
          ),
        );
      }
    }
    // 用户供应商组为空时按默认顺序预装，并在原主控未指向预设模型时落到默认供应商首项。
    if (!by_group.llm_user || by_group.llm_user.length === 0) {
      const initial = INITIAL_LLM_PROVIDER_IDS.flatMap((id) => {
        const rule = this.providers.get(id);
        return rule?.group === "llm_user" ? [rule] : [];
      });
      if (!initial.length) initial.push(this.providers.resolve(DEFAULT_CUSTOM_PROVIDER_ID));
      by_group.llm_user = initial.map((rule) =>
        create_provider_config(
          rule,
          crypto.randomUUID(),
          crypto.randomUUID(),
          config["app_language"],
        ),
      );
      // 用户供应商都是新建的，原主控只有指向预设下某个模型时才仍然有效。
      const preset_model_ids = new Set(presets.flatMap((p) => p.models.map((m) => m.id)));
      if (!preset_model_ids.has(selection.agent)) {
        const preferred = by_group.llm_user.find(
          (provider) => provider.provider === DEFAULT_INITIAL_LLM_PROVIDER_ID,
        );
        const preferred_model = preferred?.models[0];
        if (preferred_model) selection.agent = preferred_model.id;
      }
    }
    const { suspended_reset_usages } = this.apply_provider_settings(
      config,
      MODEL_GROUPS.flatMap((group) => by_group[group] ?? []),
      selection,
      true,
      this.catalog.read(),
    );
    this.startup_reset_usages = suspended_reset_usages;
    if (suspended_reset_usages.length > 0) {
      this.log_manager?.warning("已重置指向暂下架供应商的模型用途槽。", {
        context: { usages: suspended_reset_usages },
      });
    }
  }

  /** 读取本次启动因供应商暂下架而被重置的用途槽列表。 */
  public get_startup_reset_usages(): readonly LlmSelectionTarget[] {
    return [...this.startup_reset_usages];
  }

  /** 用户确认启动重置提醒后清空内存状态，避免窗口重载重复弹出。 */
  public dismiss_startup_reset_usages(): void {
    this.startup_reset_usages = [];
  }

  /** 在生命周期队列中同步校正全部供应商下模型配置并发布新目录。 */
  public async apply_catalog(
    catalog: PiModelIndex,
    commit: () => void,
    signal: AbortSignal,
    publish: () => void,
  ): Promise<void> {
    await this.runtime_gate.run_lifecycle(() => {
      signal.throwIfAborted();
      this.load_setting_with_providers(true, catalog);
      commit();
    });
    try {
      publish();
    } catch (error) {
      this.log_manager?.warning("Pi 模型能力目录已应用，事件发布失败。", { error });
    }
  }

  /** 读取模型页完整快照，供 UI 一次性恢复供应商、模型与用途状态。 */
  public get_snapshot(): ModelPageSnapshotResponse {
    const { config, providers } = this.load_setting_with_providers();
    return this.build_snapshot_response(config, providers);
  }

  /** 读取任务入口直接控制所需的非敏感模型摘要。 */
  public get_selection_snapshot(): ModelSelectionSnapshot {
    const { config, providers } = this.load_setting_with_providers();
    return this.build_selection_snapshot(config, providers);
  }

  /** 模型选择和显式思考等级在同一配置副本中校验，并由唯一出口保存一次。 */
  public select_model(request: JsonRecord): ModelSelectionSnapshot {
    const target = request["target"];
    // 搜索用途独立指向内置搜索供应商，不承载 LLM 思考等级。
    if (target === "agent_search") {
      const id = request["entry_id"];
      if (!is_search_provider_id(id) || Object.hasOwn(request, "thinking_level")) {
        fail_validation();
      }
      const { config, providers } = this.load_setting_with_providers();
      config.model_selection.agent_search = id;
      this.save_providers(config, providers);
      return this.build_selection_snapshot(config, providers);
    }
    if (target !== "agent" && target !== "agent_batch_translation" && target !== "agent_media") {
      fail_validation("target");
    }
    // 仅可跟随子用途允许 entry_id 为 null，且清除为跟随时不可同时附带 thinking_level。
    const value = request["entry_id"];
    if (
      !(value === null && target !== "agent") &&
      (typeof value !== "string" || value.trim() === "")
    ) {
      fail_validation("entry_id");
    }
    let thinking_level: ModelThinkingLevel | undefined;
    if (Object.hasOwn(request, "thinking_level")) {
      const level = request["thinking_level"];
      if (value === null || !is_model_thinking_level(level)) {
        fail_validation("thinking_level");
      }
      thinking_level = level;
    }
    const entry_id = typeof value === "string" ? value.trim() : null;
    const { config, providers } = this.load_setting_with_providers();
    if (entry_id !== null) {
      const hit = this.find_model_across_providers_or_raise(providers, entry_id);
      if (is_provider_suspended(hit.provider.rule.provider_id)) fail_validation("provider");
      if (thinking_level !== undefined) {
        if (!hit.entry.capability.available_thinking_levels.includes(thinking_level)) {
          fail_validation("thinking_level");
        }
        hit.provider.models[hit.model_index] = {
          model: { ...hit.entry.model, thinking: { level: thinking_level } },
          capability: hit.entry.capability,
        };
      }
    }
    const selection = config.model_selection;
    if (entry_id !== null) selection[target] = entry_id;
    else if (target !== "agent") selection[target] = null;
    this.save_providers(config, providers);
    return this.build_selection_snapshot(config, providers);
  }

  /** 按内置模板新增用户供应商，预带 1 条模板默认模型。 */
  public add_provider(request: JsonRecord): ModelPageSnapshotResponse {
    const rule = this.providers.get(request["provider"]);
    if (!rule || rule.group !== "llm_user") {
      fail_validation("provider");
    }
    const { config, providers } = this.load_setting_with_providers();
    const created = create_provider_config(
      rule,
      crypto.randomUUID(),
      crypto.randomUUID(),
      config["app_language"],
    );
    providers.push(this.normalize_provider_entry(created, rule));
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 更新供应商级连接与显示名，协议切换时同步联动旗下所有模型能力与速度档位。 */
  public update_provider(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const patch = request["patch"];
    if (!is_json_record(patch)) {
      fail_validation();
    }
    const { config, providers } = this.load_setting_with_providers();
    const { index, entry } = this.find_provider_or_raise(providers, provider_id);
    const { provider, rule } = entry;
    const next_meta: Omit<ProviderConfig, "models"> = { ...provider };
    let protocol_changed = false;
    for (const [key, value] of Object.entries(patch)) {
      switch (key) {
        case "protocol":
          if (!supports_provider_protocol(rule, value)) {
            fail_validation(key);
          }
          // 切协议且原地址与旧协议默认地址等价时，自动跟随新协议默认地址。
          if (value !== provider.protocol) {
            protocol_changed = true;
            if (
              !Object.hasOwn(patch, "api_url") &&
              rule.auth === "key" &&
              is_default_provider_api_url(
                provider.api_url,
                provider.protocol,
                rule.urls[provider.protocol],
              )
            ) {
              next_meta.api_url = rule.urls[value] ?? "";
            }
          }
          next_meta.protocol = value;
          break;
        case "name": {
          // 预设供应商名称跟随应用语言只读，但允许前端原样回传。
          if (
            typeof value !== "string" ||
            !value.trim() ||
            (rule.group === "llm_preset" && value !== provider.name)
          ) {
            fail_validation(key);
          }
          next_meta.name = value.trim();
          break;
        }
        case "api_url": {
          // 接口地址仅限 `key` 模式且禁止空白。
          if (rule.auth !== "key" || typeof value !== "string" || !value.trim()) {
            fail_validation(key);
          }
          next_meta.api_url = value.trim();
          break;
        }
        case "api_key": {
          // 接口密钥仅限 `key` 模式，且禁止空白或换行符。
          if (
            rule.auth !== "key" ||
            typeof value !== "string" ||
            /[\r\n]/u.test(value) ||
            !value.trim()
          ) {
            fail_validation(key);
          }
          next_meta.api_key = value.trim();
          break;
        }
        default:
          fail_validation(key);
      }
    }
    const next_models = entry.models.map(({ model }) =>
      protocol_changed
        ? {
            ...model,
            request: {
              ...model.request,
              speed_level: normalize_model_speed_level(
                next_meta.protocol,
                model.request.speed_level,
              ),
            },
          }
        : model,
    );
    providers[index] = this.normalize_provider_entry({ ...next_meta, models: next_models }, rule);
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 深拷贝用户供应商及旗下全部模型（全部生成新 UUID），插在源供应商紧后一位。 */
  public copy_provider(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const { config, providers } = this.load_setting_with_providers();
    const { index, entry } = this.find_provider_or_raise(providers, provider_id);
    if (entry.rule.group === "llm_preset") {
      fail_validation("provider");
    }
    // 同名防冲突：按 `_2`、`_3` 递增生成唯一副本名称。
    const existing_names = new Set(providers.map(({ provider }) => provider.name));
    let suffix = 2;
    let name = `${entry.provider.name}_${suffix}`;
    while (existing_names.has(name)) name = `${entry.provider.name}_${++suffix}`;
    const copied_models = entry.models.map(({ model }) => ({
      ...structuredClone(model),
      id: crypto.randomUUID(),
    }));
    const copy: ProviderConfig = {
      ...entry.provider,
      id: crypto.randomUUID(),
      name,
      models: copied_models,
    };
    providers.splice(index + 1, 0, this.normalize_provider_entry(copy, entry.rule));
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 删除用户供应商（至少保留 1 个用户供应商），并自动修复被级联删除模型的用途槽。 */
  public delete_provider(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const { config, providers } = this.load_setting_with_providers();
    const { index, entry } = this.find_provider_or_raise(providers, provider_id);
    if (entry.rule.group === "llm_preset") {
      fail_validation();
    }
    const fallback_provider = providers.find(
      (item) => item.provider.id !== provider_id && item.rule.group === "llm_user",
    );
    if (!fallback_provider) {
      fail_validation();
    }
    const removed_model_ids = new Set(entry.models.map(({ model }) => model.id));
    providers.splice(index, 1);
    repair_selection_after_removal(
      config.model_selection,
      removed_model_ids,
      fallback_provider.models[0]?.model.id ?? "",
    );
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 重置预设供应商连接与默认单模型，并平滑修复指向该预设旧模型的用途槽。 */
  public reset_preset_provider(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const { config, providers } = this.load_setting_with_providers();
    const { index, entry } = this.find_provider_or_raise(providers, provider_id);
    if (entry.rule.group !== "llm_preset") {
      fail_validation();
    }
    const previous_model_ids = new Set(entry.models.map(({ model }) => model.id));
    const reset = create_provider_config(
      entry.rule,
      entry.provider.id,
      crypto.randomUUID(),
      config["app_language"],
    );
    const normalized = this.normalize_provider_entry(reset, entry.rule);
    providers[index] = normalized;
    repair_selection_after_removal(
      config.model_selection,
      previous_model_ids,
      normalized.models[0]!.model.id,
    );
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 手动退出清除凭据并完整重置 chatgpt 预设供应商；刷新失效仅清除凭据。 */
  public async logout_chatgpt(): Promise<ChatGPTLogoutResponse> {
    if (!this.auth) throw new AppErrors.AppError("runtime.internal_invariant");
    return this.auth.logout((snapshot) => ({
      snapshot,
      models: this.reset_preset_provider({ provider_id: "chatgpt" }).snapshot,
    }));
  }

  /** 请求须完整覆盖首个供应商所在分组，校验通过后一次保存。 */
  public reorder_providers(request: JsonRecord): ModelPageSnapshotResponse {
    const ordered_ids_raw = request["ordered_provider_ids"];
    if (!Array.isArray(ordered_ids_raw) || ordered_ids_raw.length === 0) {
      fail_validation();
    }
    const first_id = String(ordered_ids_raw[0] ?? "").trim();
    if (!first_id) {
      fail_validation();
    }
    const { config, providers } = this.load_setting_with_providers();
    const { entry: first } = this.find_provider_or_raise(providers, first_id, true);
    const group = first.rule.group;
    const by_group = Object.groupBy(providers, ({ rule }) => rule.group);
    by_group[group] = this.reorder_by_ids(
      by_group[group]!,
      ordered_ids_raw,
      (entry) => entry.provider.id,
    );
    const reordered = MODEL_GROUPS.flatMap((key) => by_group[key] ?? []);
    return this.persist_config_and_build_snapshot(config, reordered);
  }

  /** 按供应商连接拉取远端可用模型列表；Vertex 与 ACP 走本地目录/CLI。 */
  public async list_available_models(request: JsonRecord): Promise<ModelListResult> {
    const { provider, rule } = this.read_provider(request);
    if (rule.auth === "agyacp") {
      if (!this.acp) throw new AppErrors.AppError("runtime.internal_invariant");
      return { models: await this.acp.list_models() };
    }
    // Vertex 没有公开通用 /models 列表端点，从本地 Pi 目录筛选支持文本输入的模型。
    if (provider.protocol === "google-vertex") {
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
    const endpoint = resolve_model_endpoint(provider.api_url, provider.protocol, "", rule.auth);
    return {
      models: await list_available_models(
        {
          auth: rule.auth,
          protocol: provider.protocol,
          api_key: provider.api_key,
        },
        endpoint.base_url,
        this.auth,
      ),
    };
  }

  /** 向指定供应商批量追加 1..N 个模型（自动去重已有项，净新增为空时拒绝）。 */
  public add_provider_models(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const raw_model_ids = request["model_ids"];
    if (!Array.isArray(raw_model_ids) || raw_model_ids.length === 0) {
      fail_validation("model_ids");
    }
    const { config, providers } = this.load_setting_with_providers();
    const { entry } = this.find_provider_or_raise(providers, provider_id);
    const seen = new Set(entry.models.map(({ model }) => model.model_id));
    const added_ids: string[] = [];
    for (const item of raw_model_ids) {
      if (typeof item !== "string" || !item.trim()) {
        fail_validation("model_ids");
      }
      const trimmed = item.trim();
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      added_ids.push(trimmed);
    }
    if (added_ids.length === 0) {
      fail_validation("model_ids");
    }
    for (const model_id of added_ids) {
      const model = create_provider_model_entry(
        entry.rule,
        crypto.randomUUID(),
        model_id,
        entry.provider.protocol,
      );
      entry.models.push(this.normalize_provider_model(entry.provider, model, entry.rule));
    }
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 更新供应商下单个模型参数（支持全模型修改 `model_id`，校验同供应商唯一性并重算能力）。 */
  public update_provider_model(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const entry_id = String(request["id"] ?? "").trim();
    const patch = request["patch"];
    if (!is_json_record(patch)) {
      fail_validation();
    }
    const { config, providers } = this.load_setting_with_providers();
    const { entry: provider_entry } = this.find_provider_or_raise(providers, provider_id);
    const { index: model_index, entry: model_entry } = this.find_model_in_provider_or_raise(
      provider_entry,
      entry_id,
    );
    const { provider, rule } = provider_entry;
    const current = model_entry.model;
    const result: MutableJsonRecord = { ...current };

    for (const [key, value] of Object.entries(patch)) {
      switch (key) {
        case "model_id": {
          if (typeof value !== "string" || !value.trim()) {
            fail_validation(key);
          }
          const text = value.trim();
          // 维护同供应商内 model_id 唯一不变量（排除自身）。
          const duplicated = provider_entry.models.some(
            ({ model }) => model.id !== current.id && model.model_id === text,
          );
          if (duplicated) {
            fail_validation(key);
          }
          result["model_id"] = text;
          break;
        }
        case "agent":
          // ACP 容量由本机代理上报，不允许手动覆写。
          if (!is_json_record(value) || rule.auth === "agyacp") {
            fail_validation(key);
          }
          result["agent"] = { ...current.agent, ...value };
          break;
        case "thinking":
          if (
            !is_json_record(value) ||
            (Object.hasOwn(value, "level") && !is_model_thinking_level(value["level"]))
          ) {
            fail_validation(key);
          }
          result["thinking"] = { ...current.thinking, ...value };
          break;
        case "request": {
          if (!is_json_record(value)) fail_validation(key);
          const fields = Object.keys(value);
          // 仅接受允许的请求扩展字段，且 ACP 模式禁止设置自定义请求头与请求体。
          if (fields.some((field) => !MODEL_REQUEST_PATCH_KEYS.has(field))) fail_validation(key);
          if (rule.auth === "agyacp" && fields.some((field) => field.startsWith("extra_"))) {
            fail_validation(key);
          }
          if (Object.hasOwn(value, "speed_level") && !is_model_speed_level(value["speed_level"])) {
            fail_validation(key);
          }
          for (const record_key of ["extra_headers", "extra_body"] as const) {
            if (Object.hasOwn(value, record_key) && !is_json_record(value[record_key])) {
              fail_validation(key);
            }
          }
          for (const flag_key of [
            "extra_headers_custom_enable",
            "extra_body_custom_enable",
          ] as const) {
            if (Object.hasOwn(value, flag_key) && typeof value[flag_key] !== "boolean") {
              fail_validation(key);
            }
          }
          result["request"] = { ...current.request, ...value };
          break;
        }
        case "threshold":
          // ACP 并发与 RPM 由应用自动控速，不允许手动覆写。
          if (
            !is_json_record(value) ||
            (rule.auth === "agyacp" &&
              (Object.hasOwn(value, "concurrency_limit") || Object.hasOwn(value, "rpm_limit")))
          ) {
            fail_validation(key);
          }
          result[key] = { ...current[key], ...value };
          break;
        case "generation":
          if (!is_json_record(value)) {
            fail_validation(key);
          }
          result[key] = { ...current[key], ...value };
          break;
        default:
          fail_validation(key);
      }
    }

    const normalized_model = normalize_provider_model_config(
      result,
      provider.protocol,
      current.id,
      current.model_id,
    );
    // ChatGPT OAuth 端点不支持自定义采样参数或覆盖保留认证头。
    if (rule.auth === "siwc") {
      const invalid =
        validate_chatgpt_generation(normalized_model.generation) ??
        (normalized_model.request.extra_headers_custom_enable
          ? validate_chatgpt_headers(normalized_model.request.extra_headers)
          : null);
      if (invalid) {
        fail_validation(invalid.field);
      }
    }
    provider_entry.models[model_index] = this.normalize_provider_model(
      provider,
      normalized_model,
      rule,
    );
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 删除供应商下的单条模型（禁止删最后 1 个，悬空用途槽安全回退）。 */
  public delete_provider_model(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const entry_id = String(request["id"] ?? "").trim();
    const { config, providers } = this.load_setting_with_providers();
    const { entry: provider_entry } = this.find_provider_or_raise(providers, provider_id);
    const { index: model_index } = this.find_model_in_provider_or_raise(provider_entry, entry_id);
    if (provider_entry.models.length <= 1) {
      fail_validation();
    }
    provider_entry.models.splice(model_index, 1);
    // 主控优先回退到同供应商剩余的首个模型，保持上下文连贯。
    repair_selection_after_removal(
      config.model_selection,
      new Set([entry_id]),
      provider_entry.models[0]!.model.id,
    );
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 按提交顺序重排指定供应商下的全部模型，要求完整覆盖且无重复。 */
  public reorder_provider_models(request: JsonRecord): ModelPageSnapshotResponse {
    const provider_id = String(request["provider_id"] ?? "").trim();
    const { config, providers } = this.load_setting_with_providers();
    const { entry: provider_entry } = this.find_provider_or_raise(providers, provider_id);
    provider_entry.models = this.reorder_by_ids(
      provider_entry.models,
      request["ordered_ids"],
      (item) => item.model.id,
      "ordered_ids",
    );
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 组合供应商连接与目标模型配置，按当前目录校正后执行连通测试。 */
  public async test_provider_model(request: JsonRecord): Promise<ModelTestResponse> {
    const { config, provider, rule } = this.read_provider(request);
    const entry_id = String(request["id"] ?? "").trim();
    const model = provider.models.find((item) => item.id === entry_id);
    if (!model) throw new AppErrors.AppError("model.not_found");
    // 测试前按最新能力目录校正思考等级与容量，确保与正式任务执行口径一致。
    const normalized = this.normalize_provider_model(provider, model, rule);
    const runtime_model = build_runtime_model_config(provider, normalized.model, rule);
    return this.model_test.run(config, runtime_model);
  }

  /** 在本次配置副本中查找，修改到提交时才生效。 */
  private find_search_model(models: readonly SearchModelConfig[], id: unknown) {
    const entry = models.find((item) => item.id === id);
    if (!entry) fail_validation();
    return entry;
  }

  /** 搜索供应商仅允许编辑独立密钥。 */
  public update_search_model(request: JsonRecord) {
    const patch = request["patch"];
    if (
      !is_json_record(patch) ||
      Object.keys(patch).length !== 1 ||
      !valid_search_key(patch["api_key"])
    ) {
      fail_validation();
    }
    const { config, providers } = this.load_setting_with_providers();
    const entry = this.find_search_model(config.search_models, request["id"]);
    entry.api_key = patch["api_key"].trim();
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 重置密钥并保留供应商的选择和顺序。 */
  public reset_search_model(request: JsonRecord) {
    const { config, providers } = this.load_setting_with_providers();
    const entry = this.find_search_model(config.search_models, request["id"]);
    entry.api_key = NO_KEY_REQUIRED;
    return this.persist_config_and_build_snapshot(config, providers);
  }

  /** 排序须完整覆盖现有条目；移除已消费的 ID 同时检出重复。 */
  public reorder_search_models(request: JsonRecord) {
    const { config, providers } = this.load_setting_with_providers();
    config.search_models = this.reorder_by_ids(
      config.search_models,
      request["ordered_ids"],
      (item) => item.id,
    );
    return this.persist_config_and_build_snapshot(config, providers);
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

  /** 按完整且无重复的 ID 列表重排目标集合，供供应商、模型与搜索排序共用。 */
  private reorder_by_ids<T>(
    items: readonly T[],
    raw_ids: unknown,
    get_id: (item: T) => string,
    field?: string,
  ): T[] {
    if (!Array.isArray(raw_ids)) fail_validation(field);
    const ordered_ids = raw_ids.map((value) => String(value).trim()).filter(Boolean);
    if (ordered_ids.length !== items.length) fail_validation(field);
    const remaining = new Map(items.map((item) => [get_id(item), item]));
    return ordered_ids.map((id) => {
      const item = remaining.get(id);
      if (item === undefined) fail_validation(field);
      remaining.delete(id); // 再次遇到同一 ID 即判定为重复
      return item;
    });
  }

  /** 列表与测试请求只解析选定的供应商，并统一拒绝已下架供应商。 */
  private read_provider(request: JsonRecord) {
    const config = this.app_setting_service.read_setting();
    const provider_id = String(request["provider_id"] ?? "").trim();
    const record = read_config_provider_records(config).find(
      (item) => String(item["id"] ?? "").trim() === provider_id,
    );
    if (!record) throw new AppErrors.AppError("model.not_found");
    const rule = this.providers.resolve(record["provider"]);
    if (is_provider_suspended(rule.provider_id)) fail_validation("provider");
    const provider = normalize_provider_config(
      record,
      rule,
      () => provider_id,
      config["app_language"],
    );
    return { config, provider, rule };
  }

  /** 唯一配置落盘出口；历史 `models` 键由 `Setting.to_json()` 统一移除。 */
  private save_providers(
    config: ModelSettings,
    providers: readonly NormalizedProvider[],
    persisted = providers.map((entry) => this.export_provider(entry)),
  ): void {
    this.app_setting_service.save_setting({ ...config, providers: persisted });
  }

  /** 保存编辑结果后返回独立的管理快照。 */
  private persist_config_and_build_snapshot(
    config: ModelSettings,
    providers: readonly NormalizedProvider[],
  ): ModelPageSnapshotResponse {
    this.save_providers(config, providers);
    return this.build_snapshot_response(config, providers);
  }

  /** 读取当前配置，目录刷新和编辑操作在各自的写入时机应用校正。 */
  private load_setting_with_providers(persist_changes = false, catalog = this.catalog.read()) {
    const config = this.app_setting_service.read_setting();
    const providers = read_config_provider_records(config).map((record) =>
      normalize_provider_config(
        record,
        this.providers.resolve(record["provider"]),
        () => crypto.randomUUID(),
        config["app_language"],
      ),
    );
    return this.apply_provider_settings(
      config,
      providers,
      config["model_selection"],
      persist_changes,
      catalog,
    );
  }

  /** 供应商、子模型能力与用途选择同时校正，编辑操作推迟到提交时写入。 */
  private apply_provider_settings(
    config: MutableJsonRecord,
    records: ProviderConfig[],
    selection: unknown,
    persist_changes: boolean,
    catalog: PiModelIndex,
  ) {
    const locale = resolve_app_locale(config["app_language"]);
    const providers = records.map((record) => {
      const rule = this.providers.resolve(record.provider);
      const provider: ProviderConfig =
        rule.group === "llm_preset"
          ? { ...record, name: get_provider_display_name(rule, locale) }
          : record;
      return this.normalize_provider_entry(provider, rule, catalog);
    });
    const { selection: model_selection, suspended_reset_usages } =
      this.normalize_selection_for_providers(selection, providers);
    const search_models = normalize_search_models(config["search_models"]);
    const updated: ModelSettings = { ...config, model_selection, search_models };
    // 仅当存在历史 `models` 键或任一受管配置发生实际变更时才落盘。
    if (persist_changes) {
      const persisted = providers.map((entry) => this.export_provider(entry));
      const has_legacy_models_key =
        Object.hasOwn(config, "models") && config["models"] !== undefined;
      if (
        has_legacy_models_key ||
        !isDeepStrictEqual(config["providers"], persisted) ||
        !isDeepStrictEqual(config["model_selection"], model_selection) ||
        !isDeepStrictEqual(config["search_models"], search_models)
      ) {
        this.save_providers(updated, providers, persisted);
      }
    }
    return { config: updated, providers, suspended_reset_usages };
  }

  /** 将供应商连接元数据与归一化子模型列表组装为持久化对象。 */
  private export_provider(entry: NormalizedProvider): ProviderConfig {
    return {
      ...entry.provider,
      models: entry.models.map(({ model }) => model),
    };
  }

  /** 对单个供应商下全部子模型执行能力校正。 */
  private normalize_provider_entry(
    provider: ProviderConfig,
    rule: ProviderCatalogEntry,
    catalog = this.catalog.read(),
  ): NormalizedProvider {
    const { models: raw_models, ...meta } = provider;
    const models = raw_models.map((model) =>
      this.normalize_provider_model(meta, model, rule, catalog),
    );
    return { provider: meta, rule, models };
  }

  /** 持久化前按当前能力目录修正单个模型的思考等级与 Agent 容量。 */
  private normalize_provider_model(
    provider: Readonly<Omit<ProviderConfig, "models">>,
    model: ProviderModelConfig,
    rule: ProviderCatalogEntry,
    catalog = this.catalog.read(),
  ): NormalizedProviderModel {
    const runtime = build_runtime_model_config(provider, model, rule);
    const capability = resolve_model_capability(runtime, catalog, this.providers, this.acp);
    const thinking_level = adjust_model_thinking_level(
      model.thinking.level,
      capability.available_thinking_levels,
    );
    return {
      model: { ...model, agent: capability.agent_config, thinking: { level: thinking_level } },
      capability,
    };
  }

  /** 查找供应商实例；默认拒绝已下架供应商，仅同组排序显式放行。 */
  private find_provider_or_raise(
    providers: readonly NormalizedProvider[],
    provider_id: string,
    allow_suspended = false,
  ): { index: number; entry: NormalizedProvider } {
    const index = providers.findIndex(({ provider }) => provider.id === provider_id);
    const entry = providers[index];
    if (entry === undefined) throw new AppErrors.AppError("model.not_found");
    if (!allow_suspended && is_provider_suspended(entry.rule.provider_id)) {
      fail_validation("provider");
    }
    return { index, entry };
  }

  /** 在指定供应商内查找单模型，未命中抛出稳定业务错误。 */
  private find_model_in_provider_or_raise(
    provider_entry: NormalizedProvider,
    entry_id: string,
  ): { index: number; entry: NormalizedProviderModel } {
    const index = provider_entry.models.findIndex(({ model }) => model.id === entry_id);
    const entry = provider_entry.models[index];
    if (entry === undefined) throw new AppErrors.AppError("model.not_found");
    return { index, entry };
  }

  /** 跨全部供应商按模型 UUID 查找，供用途槽选择与等级调整使用。 */
  private find_model_across_providers_or_raise(
    providers: readonly NormalizedProvider[],
    entry_id: string,
  ): {
    provider: NormalizedProvider;
    model_index: number;
    entry: NormalizedProviderModel;
  } {
    for (const provider of providers) {
      const model_index = provider.models.findIndex(({ model }) => model.id === entry_id);
      if (model_index >= 0) {
        return { provider, model_index, entry: provider.models[model_index]! };
      }
    }
    throw new AppErrors.AppError("model.not_found");
  }

  /** 只保留有效且未下架的模型 UUID；主控失效优先回退用户供应商首项，可跟随用途回退 null。 */
  private normalize_selection_for_providers(
    value: unknown,
    providers: readonly NormalizedProvider[],
  ): { selection: ModelSelection; suspended_reset_usages: LlmSelectionTarget[] } {
    const selection = normalize_model_selection(value);
    const available_ids = new Set<string>(); // 未下架供应商下的全部有效模型 ID
    const suspended_ids = new Set<string>(); // 暂下架供应商下的模型 ID，用于区分主动重置与普通悬空
    let fallback_user_id = ""; // 主控优先回退目标：用户供应商首项
    let fallback_preset_id = ""; // 主控兜底回退目标：非下架预设首项
    for (const provider of providers) {
      if (is_provider_suspended(provider.rule.provider_id)) {
        for (const { model } of provider.models) suspended_ids.add(model.id);
        continue;
      }
      for (const { model } of provider.models) {
        if (provider.rule.group === "llm_user") {
          if (!fallback_user_id) fallback_user_id = model.id;
        } else if (!fallback_preset_id) {
          fallback_preset_id = model.id;
        }
        available_ids.add(model.id);
      }
    }
    const fallback_id = fallback_user_id || fallback_preset_id;
    const suspended_reset_usages: LlmSelectionTarget[] = []; // 按固定用途顺序收集本次被下架触发重置的槽位
    for (const usage of LLM_SELECTION_TARGETS) {
      if (usage === "agent") {
        if (!available_ids.has(selection.agent)) {
          if (suspended_ids.has(selection.agent)) suspended_reset_usages.push("agent");
          selection.agent = fallback_id;
        }
      } else if (selection[usage] !== null && !available_ids.has(selection[usage])) {
        if (suspended_ids.has(selection[usage])) suspended_reset_usages.push(usage);
        selection[usage] = null;
      }
    }
    return { selection, suspended_reset_usages };
  }

  /** 构造模型管理页全量快照（在输出边界隔离嵌套引用）。 */
  private build_snapshot_response(
    config: ModelSettings,
    providers: readonly NormalizedProvider[],
  ): ModelPageSnapshotResponse {
    return {
      snapshot: {
        model_selection: { ...config.model_selection },
        search_models: config.search_models.map((item) => ({
          ...item,
          ...SEARCH_PROVIDERS[item.id],
          icon: this.providers.get_search_icon(item.id),
        })),
        providers: providers.map(({ provider, rule, models }) => ({
          id: provider.id,
          provider: provider.provider,
          name: provider.name,
          protocol: provider.protocol,
          api_url: provider.api_url,
          api_key: provider.api_key,
          group: rule.group,
          auth: rule.auth,
          models: models.map(({ model, capability }) => ({
            ...model,
            agent_limits: capability.agent_limits,
            available_thinking_levels: [...capability.available_thinking_levels],
          })),
        })),
      },
    };
  }

  /** 生成任务入口需要的非敏感窄快照，按用户配置顺序输出供应商实例与旗下模型。 */
  private build_selection_snapshot(
    config: ModelSettings,
    providers: readonly NormalizedProvider[],
  ): ModelSelectionSnapshot {
    const selection_providers: ModelSelectionProvider[] = [];
    const options: ModelSelectionOption[] = [];
    for (const { provider, rule, models } of providers) {
      if (is_provider_suspended(rule.provider_id)) continue;
      selection_providers.push({
        id: provider.id,
        group: rule.group,
        name: provider.name,
        icon: rule.icon,
      });
      for (const { model, capability } of models) {
        options.push({
          id: model.id,
          provider_id: provider.id,
          provider_name: provider.name,
          model_id: model.model_id,
          agent_limits: capability.agent_limits,
          thinking_level: model.thinking.level,
          available_thinking_levels: [...capability.available_thinking_levels],
        });
      }
    }
    return {
      model_selection: { ...config.model_selection },
      search_models: config.search_models.map(({ id }) => ({
        id,
        name: SEARCH_PROVIDERS[id].name,
        icon: this.providers.get_search_icon(id),
      })),
      models: options,
      providers: selection_providers,
    };
  }
}
