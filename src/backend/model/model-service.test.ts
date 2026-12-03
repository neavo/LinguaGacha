import { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { providers } from "../../test/model-provider-fixture";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";

import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import type { LLMClientPort } from "../llm/llm-types";
import { create_pi_model_index, type PiCatalogModel } from "../llm/pi-model-index";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import { GlobalOperationGate } from "../runtime-operation-gate";
import { read_config_model_records, resolve_model_for_usage } from "./model-config-resolver";
import { ModelService } from "./model-service";

/** 配置校验与旧值修正使用自有能力，避免供应商目录更新改变测试前提。 */
const LEVEL_CATALOG: PiCatalogModel[] = [
  {
    id: "low-only",
    provider: "openai",
    api: "openai-completions",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_000,
    thinkingLevelMap: {
      off: "off",
      minimal: null,
      low: "low",
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    },
  },
  {
    id: "high-only",
    provider: "openai",
    api: "openai-responses",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_000,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    },
  },
];

const catalog = create_pi_model_catalog_fixture([
  ...LEVEL_CATALOG,
  {
    ...LEVEL_CATALOG[0]!,
    id: "full-levels",
    thinkingLevelMap: {
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
  },
  {
    ...LEVEL_CATALOG[0]!,
    id: "no-max",
    thinkingLevelMap: { off: "none", low: "low", high: "high", xhigh: "xhigh", max: null },
  },
]);

const cleanup_roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    cleanup_roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("ModelService 配置管理", () => {
  it("搜索配置按用户顺序持久化，选择快照只公开身份和图标", async () => {
    const { service, app_setting_service, process_fetch, runtime_gate } =
      await create_model_service([create_model({ id: "exa" })]);
    const initial = service.get_snapshot().snapshot;
    const ids = initial.search_models.map((item) => item.id).reverse();
    expect(() =>
      service.reorder_search_models({ ordered_ids: [...ids.slice(1), ids[1]!] }),
    ).toThrow();
    service.reorder_search_models({ ordered_ids: ids });
    for (const patch of [
      { api_key: "x\ny" },
      { api_key: " " },
      { api_key: "valid", name: "other" },
    ])
      expect(() => service.update_search_model({ id: "exa", patch })).toThrow();
    service.update_search_model({ id: "exa", patch: { api_key: " search-only " } });
    const selected = service.select_model({ target: "agent_search", model_id: "exa" });
    expect(selected.model_selection.agent).toBe(initial.model_selection.agent);
    expect(selected.search_models.map((item) => item.id)).toEqual(ids);
    expect(selected.search_models.find((item) => item.id === "exa")).not.toHaveProperty("api_key");
    expect(app_setting_service.read_setting()["search_models"]).toContainEqual({
      id: "exa",
      api_key: "search-only",
    });
    expect(app_setting_service.read_settings_snapshot().settings).not.toHaveProperty(
      "search_models",
    );
    for (const request of [
      { model_id: null },
      { model_id: "missing" },
      { model_id: "exa", thinking_level: "OFF" },
    ])
      expect(() => service.select_model({ target: "agent_search", ...request })).toThrow();
    process_fetch.mockResolvedValueOnce(new Response("quota", { status: 429 }));
    const pending = service.test_search_model({ id: "exa" });
    expect(runtime_gate.modelTest).toBe(true);
    await expect(pending).resolves.toMatchObject({
      success: false,
      error_reason: "HTTP 429: quota",
    });
    expect(runtime_gate.modelTest).toBe(false);
    expect(
      service.reset_search_model({ id: "exa" }).snapshot.search_models.map((item) => item.id),
    ).toEqual(ids);
    await expect(service.test_search_model({ id: "exa" })).resolves.toMatchObject({
      success: false,
      result_msg: expect.stringContaining("密钥"),
    });
    expect(process_fetch).toHaveBeenCalledOnce();
  });
  it.each([true, false])("Vertex 直接返回文本目录候选，目录有数据：%s", async (has_models) => {
    const vertex: PiCatalogModel = {
      ...LEVEL_CATALOG[0]!,
      id: "gemini-fixture",
      name: "Gemini fixture",
      api: "google-vertex",
      provider: "google-vertex",
      input: ["text", "image"],
    };
    const catalog_models = has_models
      ? [
          vertex,
          vertex,
          { ...vertex, id: "image-only", input: ["image"] as const },
          { ...vertex, api: "google-generative-ai", id: "developer-only" },
        ]
      : [];
    const read = vi.spyOn(catalog, "read").mockReturnValue(create_pi_model_index(catalog_models));
    const { service, process_fetch } = await create_model_service([
      create_model({
        id: "vertex",
        provider: "google-vertex",
        protocol: "google-vertex",
        api_url: "https://aiplatform.googleapis.com/v1",
        model_id: "gemini-fixture",
        api_key: "",
      }),
    ]);
    await expect(service.list_available_models({ model_id: "vertex" })).resolves.toEqual({
      models: has_models ? [{ id: vertex.id, name: vertex.name }] : [],
    });
    expect(process_fetch).not.toHaveBeenCalled();
    read.mockRestore();
  });

  it("远端模型列表使用统一解析的根地址", async () => {
    const { service, process_fetch } = await create_model_service([
      create_model({
        id: "remote",
        protocol: "anthropic-messages",
        api_url: "https://proxy.example/v1/messages",
        model_id: "claude-fixture",
      }),
    ]);
    process_fetch.mockResolvedValue(json_response({ data: [{ id: "claude-fixture" }] }));
    await expect(service.list_available_models({ model_id: "remote" })).resolves.toEqual({
      models: [{ id: "claude-fixture", name: "claude-fixture" }],
    });
    await expect(service.list_available_models({ model_id: "missing" })).rejects.toMatchObject({
      code: "model.not_found",
    });
    expect(process_fetch).toHaveBeenCalledWith(
      "https://proxy.example/v1/models",
      expect.objectContaining({ method: "GET" }),
    );
  });
  it("配置保存失败时不切换目录或发布成功", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({ provider: "openai", thinking: { level: "HIGH" } }),
    ]);
    const candidate = create_pi_model_index(
      catalog
        .read()
        .models.map((model) =>
          model.id === "full-levels" ? { ...model, reasoning: false } : model,
        ),
    );
    vi.spyOn(app_setting_service, "save_setting").mockImplementation(() => {
      throw new Error("disk failed");
    });
    const commit = vi.fn();
    const publish = vi.fn();
    await expect(
      service.apply_catalog(candidate, commit, new AbortController().signal, publish),
    ).rejects.toThrow("disk failed");
    expect(commit).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
  it("保留有效关闭配置，切换思考后可保存并重新关闭", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({
        id: "active",
        protocol: "openai-responses",
        model_id: "no-max",
        provider: "openai",
      }),
    ]);
    expect(
      service.get_selection_snapshot().models.find((model) => model.id === "active")
        ?.thinking_level,
    ).toBe("OFF");
    service.select_model({ target: "agent", model_id: "active" });

    for (const level of ["HIGH", "OFF"] as const) {
      service.select_model({ target: "agent", model_id: "active", thinking_level: level });

      expect(
        service.get_selection_snapshot().models.find((model) => model.id === "active")
          ?.thinking_level,
      ).toBe(level);
      expect(
        read_config_model_records(app_setting_service.read_setting()).find(
          (model) => model["id"] === "active",
        )?.["thinking"],
      ).toEqual({
        level,
      });
    }
  });

  it.each(["agent_batch_translation", "agent_media"] as const)(
    "%s 独立保存，删除模型恢复跟随",
    async (target) => {
      const { service, app_setting_service } = await create_model_service([
        create_model({ id: "a", provider: "custom" }),
        create_model({ id: "b", provider: "custom" }),
      ]);
      const original = service.get_selection_snapshot().model_selection;
      expect(original[target]).toBeNull();
      expect(() => service.select_model({ target, model_id: "missing" })).toThrow(
        expect.objectContaining({ code: "model.not_found" }),
      );
      const selected = service.select_model({ target, model_id: "b" });
      expect(selected.model_selection).toEqual({ ...original, [target]: "b" });
      expect(app_setting_service.read_setting()["model_selection"]).toEqual(
        selected.model_selection,
      );
      expect(service.select_model({ target, model_id: null }).model_selection[target]).toBeNull();
      service.select_model({ target, model_id: "b" });
      service.delete_model({ model_id: "b" });
      expect(service.get_selection_snapshot().model_selection[target]).toBeNull();
    },
  );

  it.each(["agent", "agent_batch_translation", "agent_media"])(
    "%s 组合选择和模型全局等级保存一次",
    async (target) => {
      const { service, app_setting_service } = await create_model_service([
        create_model({ id: "a", provider: "openai", model_id: "full-levels" }),
        create_model({ id: "b", provider: "openai", model_id: "full-levels" }),
      ]);
      service.select_model({ target: "agent", model_id: "a" });
      const original = service.get_selection_snapshot().model_selection;
      const save = vi.spyOn(app_setting_service, "save_setting");
      const selected = service.select_model({ target, model_id: "b", thinking_level: "HIGH" });
      expect(save).toHaveBeenCalledOnce();
      expect(selected.model_selection).toEqual({ ...original, [target]: "b" });
      expect(selected.models.find((model) => model.id === "b")?.thinking_level).toBe("HIGH");
      expect(
        read_config_model_records(app_setting_service.read_setting()).find(
          (model) => model["id"] === "b",
        )?.["thinking"],
      ).toEqual({ level: "HIGH" });
      const changed = service.select_model({ target, model_id: "b", thinking_level: "LOW" });
      expect(changed.models.find((model) => model.id === "b")?.thinking_level).toBe("LOW");
      expect(
        service.select_model({ target, model_id: "b" }).models.find((model) => model.id === "b")
          ?.thinking_level,
      ).toBe("LOW");
      const before_failure = app_setting_service.read_setting(); // 失败必须同时保留选择和全局等级。
      save.mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      expect(() => service.select_model({ target, model_id: "a", thinking_level: "HIGH" })).toThrow(
        "disk full",
      );
      expect(app_setting_service.read_setting()).toEqual(before_failure);
    },
  );

  it.each<JsonRecord>([
    { target: "unknown", model_id: "a" },
    { target: "translation", model_id: "a" },
    { usage: "agent", model_id: "a" },
    { target: "agent", model_id: " " },
    { target: "agent", model_id: null },
    { target: "agent", model_id: "a", thinking_level: "HIGH" },
    { target: "agent_batch_translation", model_id: null, thinking_level: "HIGH" },
    { target: "agent_media", model_id: null, thinking_level: "HIGH" },
    { target: "agent", model_id: "a", thinking_level: "UNKNOWN" },
    { target: "agent", model_id: "a", thinking_level: "MAX" },
  ])("非法组合在保存前拒绝：%j", async (request) => {
    vi.spyOn(catalog, "read").mockReturnValue(create_pi_model_index(LEVEL_CATALOG));
    const { service, app_setting_service } = await create_model_service([
      create_model({ id: "a", provider: "openai", model_id: "low-only" }),
    ]);
    service.get_selection_snapshot();
    const before = app_setting_service.read_setting();
    const save = vi.spyOn(app_setting_service, "save_setting");
    expect(() => service.select_model(request)).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    expect(save).not.toHaveBeenCalled();
    expect(app_setting_service.read_setting()).toEqual(before);
  });

  it("混合配置在启动时一次写回模型和用途，再次启动保留模型 ID 并跳过写回", async () => {
    const { paths, app_setting_service, llm_request, runtime_gate } = await create_model_service(
      [],
    );
    app_setting_service.save_setting({
      models: [
        create_model({ id: "" }),
        { id: "proxy", provider: "deepseek", protocol: "unknown", api_url: "https://proxy.test" },
      ],
      model_selection: { agent_media: "proxy" },
    });
    const start = () => {
      const settings = new AppSettingService(paths);
      const save = vi.spyOn(settings, "save_setting");
      const service = new ModelService(
        settings,
        { request: llm_request },
        runtime_gate,
        catalog,
        providers,
      );
      service.initialize_settings();
      return { config: settings.read_setting(), save };
    };
    const first = start();
    expect(first.save).toHaveBeenCalledOnce();
    expect(first.config["model_selection"]).toMatchObject({ agent_media: "proxy" });
    const custom = read_config_model_records(first.config).find(
      (model) => model.provider === "custom",
    );
    expect(read_config_model_records(first.config)).toContainEqual(
      expect.objectContaining({ id: "proxy", provider: "deepseek", protocol: "openai-responses" }),
    );
    expect(custom?.id).toEqual(expect.stringMatching(/\S/u));
    const second = start();
    expect(second.save).not.toHaveBeenCalled();
    expect(second.config).toEqual(first.config);
  });

  it.each([
    [[], ["openai", "anthropic", "google", "deepseek"]],
    [
      ["anthropic", "deepseek"],
      ["openai", "google"],
    ],
    [["openai", "anthropic", "google", "deepseek"], ["custom"]],
  ])("空用户组按预装顺序补齐，目录缺项 %j", async (missing, expected) => {
    const get = providers.get.bind(providers);
    vi.spyOn(providers, "get").mockImplementation((id) =>
      typeof id === "string" && missing.includes(id) ? undefined : get(id),
    );
    const { service } = await create_model_service([]);
    const { models, model_selection } = service.get_snapshot().snapshot;
    expect(
      models.filter((model) => model.group === "llm_user").map((model) => model.provider),
    ).toEqual(expected);
    expect(model_selection.agent).toBe(
      models.find((model) => model.provider === "deepseek")?.id ?? models[0]!.id,
    );
  });

  it("补齐模型后保留原先选中的预设", async () => {
    const { service, app_setting_service } = await create_model_service([]);
    app_setting_service.save_setting({
      models: [],
      model_selection: { agent: "sakura" },
    });
    service.initialize_settings();
    expect(app_setting_service.read_setting()["model_selection"]).toMatchObject({
      agent: "sakura",
    });
  });

  it("Sakura 固定预设保留连接设置，重置后仍供同一用途使用", async () => {
    const { service } = await create_model_service([]);
    const initial = service.get_snapshot().snapshot.models;
    const preset = initial.find((model) => model.id === "sakura")!;
    const customs = initial.filter((model) => model.group === "llm_user");
    for (const model of customs.slice(1)) service.delete_model({ model_id: model.id });
    expect(() => service.delete_model({ model_id: customs[0]!.id })).toThrow();
    expect(() => service.add_model({ provider: "sakura" })).toThrow();
    expect(() => service.copy_model({ model_id: "sakura" })).toThrow();
    expect(() => service.delete_model({ model_id: "sakura" })).toThrow();

    service.select_model({ target: "agent_batch_translation", model_id: "sakura" });
    expect(() =>
      service.update_model({ model_id: "sakura", patch: { protocol: "anthropic-messages" } }),
    ).toThrow();
    const connection = {
      protocol: "openai-responses",
      api_url: "http://sakura.lan:8080",
      api_key: "local-key",
    };
    service.update_model({ model_id: "sakura", patch: connection });
    service.initialize_settings();
    expect(
      service.get_snapshot().snapshot.models.filter((model) => model.provider === "sakura"),
    ).toMatchObject([{ id: "sakura", ...connection }]);
    const reset = service.reset_preset_model({ model_id: "sakura" });
    expect(reset.snapshot.models.find((model) => model.id === "sakura")).toMatchObject({
      protocol: preset.protocol,
      api_url: preset.api_url,
      api_key: preset.api_key,
    });
    expect(service.get_selection_snapshot().model_selection.agent_batch_translation).toBe("sakura");
    const custom = service.add_model({ provider: "custom" }).snapshot.models.at(-1)!;
    expect(() =>
      service.update_model({ model_id: custom.id, patch: { protocol: "siwc" } }),
    ).toThrow();
  });
  it("副本使用连续数字名称并紧贴源模型", async () => {
    const { service } = await create_model_service([
      create_model({ id: "a", name: "Gemini" }),
      create_model({ id: "b", name: "Claude" }),
    ]);

    service.copy_model({ model_id: "a" });
    const second = service.copy_model({ model_id: "a" }).snapshot;
    const custom_names = second.models
      .filter((model) => model.group === "llm_user")
      .map((model) => model.name);
    expect(custom_names).toEqual(["Gemini", "Gemini_3", "Gemini_2", "Claude"]);
  });
  it("显示名称独立于远端模型标识，副本可供不同任务选择", async () => {
    const { service, app_setting_service } = await create_model_service([]);
    const added = service.add_model({ provider: "custom" }).snapshot.models.at(-1)!;
    service.update_model({ model_id: added.id, patch: { name: "日译中" } });
    service.update_model({ model_id: added.id, patch: { model_id: "shared-model" } });
    const copied = service.copy_model({ model_id: added.id }).snapshot.models;
    const copied_model_id = copied[copied.findIndex((model) => model.id === added.id) + 1]!.id;
    service.update_model({ model_id: copied_model_id, patch: { name: "术语提取" } });
    service.select_model({ target: "agent_batch_translation", model_id: added.id });
    service.select_model({ target: "agent", model_id: copied_model_id });
    service.initialize_settings();
    const config = app_setting_service.read_setting();
    expect(resolve_model_for_usage(config, "agent_batch_translation", providers)).toMatchObject({
      id: added.id,
      name: "日译中",
      model_id: "shared-model",
    });
    expect(resolve_model_for_usage(config, "agent", providers)).toMatchObject({
      id: copied_model_id,
      name: "术语提取",
      model_id: "shared-model",
    });
  });
  it("旧预设名称在加载时修正，手动退出只恢复 ChatGPT 配置", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({ id: "chatgpt", provider: "chatgpt", protocol: "siwc", name: "old" }),
    ]);
    const initial = service.get_snapshot().snapshot;
    const chatgpt = initial.models.find((m) => m.id === "chatgpt")!;
    expect(chatgpt.name).not.toBe("old");
    expect(read_config_model_records(app_setting_service.read_setting())).toContainEqual(
      expect.objectContaining({ id: "chatgpt", name: chatgpt.name }),
    );
    expect(() =>
      service.update_model({ model_id: chatgpt.id, patch: { name: "renamed" } }),
    ).toThrow(
      expect.objectContaining({
        code: "request.validation_failed",
        public_details: { field: "name" },
      }),
    );
    const selection = service.select_model({
      target: "agent_batch_translation",
      model_id: "chatgpt",
    }).model_selection;
    service.update_model({ model_id: "chatgpt", patch: { model_id: "changed" } });
    const result = await service.logout_chatgpt();
    expect(result.snapshot).toMatchObject({ connected: false, email: null });
    expect(result.models.models.find((model) => model.id === "chatgpt")).toMatchObject({
      model_id: providers.resolve("chatgpt").model_id,
      name: chatgpt.name,
    });
    expect(result.models.models.filter((model) => model.id !== "chatgpt")).toEqual(
      initial.models.filter((model) => model.id !== "chatgpt"),
    );
    expect(service.get_selection_snapshot().model_selection).toEqual(selection);
  });

  it("切换协议跟随默认地址、保留自定义地址并重置不支持的速度等级", async () => {
    const { service } = await create_model_service([]);
    const model_id = service
      .get_snapshot()
      .snapshot.models.find((model) => model.provider === "deepseek")!.id;
    const patch = (patch: JsonRecord) =>
      service
        .update_model({ model_id, patch })
        .snapshot.models.find((model) => model.id === model_id)!;
    expect(patch({ request: { speed_level: "FAST" } }).request.speed_level).toBe("FAST");
    patch({ api_url: "https://api.deepseek.com/" });
    expect(patch({ protocol: "anthropic-messages" })).toMatchObject({
      api_url: providers.resolve("deepseek").urls["anthropic-messages"],
      request: { speed_level: "DEFAULT" },
    });
    expect(patch({ protocol: "openai-responses" }).request.speed_level).toBe("DEFAULT");
    expect(
      patch({ api_url: "https://proxy.example", protocol: "anthropic-messages" }).api_url,
    ).toBe("https://proxy.example");
    expect(patch({ protocol: "openai-completions" }).api_url).toBe("https://proxy.example");
    expect(() => patch({ protocol: "siwc" })).toThrow();
  });
  it("未知供应商不能新增模型", async () => {
    const { service } = await create_model_service([]);

    expect(() => service.add_model({ provider: "unknown" })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });

  it("选择单个用途不会改变另外两个用途，且公开快照不含敏感配置", async () => {
    const { service } = await create_model_service([
      create_model({
        id: "chatgpt",
        provider: "chatgpt",
        protocol: "siwc",
        model_id: "full-levels",
      }),
      create_model({ id: "openai-a", provider: "custom" }),
      create_model({ id: "openai-b", provider: "custom" }),
    ]);

    const snapshot = service.select_model({ target: "agent", model_id: "openai-a" });
    const management = service.get_snapshot().snapshot;

    expect(snapshot.model_selection).toEqual({
      agent: "openai-a",
      agent_batch_translation: null,
      agent_search: "deepseek",
      agent_media: null,
    });
    expect(management.model_selection).toEqual(snapshot.model_selection);
    expect(snapshot.models[0]).toEqual({
      id: "chatgpt",
      provider: "chatgpt",
      group: "llm_preset",
      name: expect.any(String),
      agent_limits: {
        context_window: expect.any(Number),
        max_output_tokens: expect.any(Number),
      },
      thinking_level: "OFF",
      available_thinking_levels: expect.any(Array),
    });
    expect(snapshot.providers).toContainEqual({
      provider_id: "chatgpt",
      icon: providers.resolve("chatgpt").icon,
    });
    expect(snapshot.providers.filter((provider) => provider.provider_id === "custom")).toEqual([
      { provider_id: "custom", icon: providers.resolve("custom").icon },
    ]);
    expect(management.models[0]?.["agent"]).toEqual({
      context_window: 0,
      max_output_tokens: 0,
    });
  });

  it("选择 ACP 模型时按当前账户报告的思考等级校验", async () => {
    const { app_setting_service, llm_request, runtime_gate } = await create_model_service([]);
    const service = new ModelService(
      app_setting_service,
      { request: llm_request },
      runtime_gate,
      catalog,
      providers,
      undefined,
      undefined,
      {
        list_models: async () => [],
        get_cached_model_capability: () => ({ levels: ["DEFAULT", "LOW"] }),
      },
    );
    const initial = app_setting_service.read_setting();

    expect(() =>
      service.select_model({ target: "agent", model_id: "antigravity", thinking_level: "HIGH" }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    expect(app_setting_service.read_setting()).toEqual(initial);
  });

  it("模型页公开 ACP 生效容量并拒绝写入手动 Agent 容量", async () => {
    const { service } = await create_model_service([]);
    const model_id = "antigravity";
    const management = service.get_snapshot().snapshot.models.find(({ id }) => id === model_id);
    const selection = service.get_selection_snapshot().models.find(({ id }) => id === model_id)!;
    expect(management?.agent_limits).toEqual(selection.agent_limits);

    expect(() =>
      service.update_model({
        model_id,
        patch: { agent: { context_window: 900_000 } },
      }),
    ).toThrow(
      expect.objectContaining({
        code: "request.validation_failed",
        public_details: { field: "agent" },
      }),
    );
  });

  it("修改模型 ID 与选择模型时都保持有效思考等级", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({
        protocol: "openai-responses",
        id: "edited",
        provider: "openai",
        model_id: "full-levels",
        thinking: { level: "MAX" },
      }),
      create_model({
        id: "stale",
        model_id: "high-only",
        thinking: { level: "XHIGH" },
        provider: "openai",
      }),
    ]);

    const edited_snapshot = service.update_model({
      model_id: "edited",
      patch: { model_id: "no-max" },
    }).snapshot;
    expect(edited_snapshot.models.find((model) => model["id"] === "edited")?.["thinking"]).toEqual({
      level: "XHIGH",
    });

    const selected_snapshot = service.select_model({ target: "agent", model_id: "stale" });
    expect(selected_snapshot.models.find((model) => model["id"] === "stale")).toMatchObject({
      thinking_level: "HIGH",
      available_thinking_levels: ["DEFAULT", "HIGH"],
    });
    const persisted = read_config_model_records(app_setting_service.read_setting());
    expect(persisted.find((model) => model["id"] === "stale")?.["thinking"]).toEqual({
      level: "HIGH",
    });
  });

  it("删除被用途引用的模型时主控回退同类型模型、子用途恢复跟随主控", async () => {
    const { service } = await create_model_service([
      create_model({ id: "chatgpt", provider: "chatgpt", protocol: "siwc" }),
      create_model({ id: "openai-a", provider: "custom" }),
      create_model({ id: "openai-b", provider: "custom" }),
    ]);
    service.select_model({ target: "agent", model_id: "openai-a" });
    service.select_model({ target: "agent_batch_translation", model_id: "openai-a" });
    service.select_model({ target: "agent_media", model_id: "chatgpt" });

    const management_snapshot = service.delete_model({ model_id: "openai-a" }).snapshot;
    const selection = service.get_selection_snapshot();

    expect(selection.model_selection).toEqual({
      agent: "openai-b",
      agent_batch_translation: null,
      agent_search: "deepseek",
      agent_media: "chatgpt",
    });
    expect(management_snapshot.model_selection).toEqual(selection.model_selection);
    expect(management_snapshot.models.map((model) => model["id"])).not.toContain("openai-a");
  });

  it("只读快照可校正旧配置且不会写盘", async () => {
    const { service, app_setting_service } = await create_model_service([]);
    app_setting_service.save_setting({
      models: [create_model({ id: "old", thinking: { level: "UNKNOWN" } })],
    });
    const save = vi.spyOn(app_setting_service, "save_setting");
    expect(service.get_snapshot().snapshot.models[0]?.thinking.level).toBe("OFF");
    expect(service.get_selection_snapshot().model_selection.agent).toBe("old");
    expect(save).not.toHaveBeenCalled();
  });
  it("密钥去除首尾空格并拒绝清空、多行密钥及非法思考等级", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({ id: "key" }),
    ]);
    service.update_model({
      model_id: "key",
      patch: { api_key: "  secret  ", request: { unknown: true } },
    });
    const record = read_config_model_records(app_setting_service.read_setting()).find(
      (model) => model.id === "key",
    );
    expect(record?.api_key).toBe("secret");
    expect(record?.request).not.toHaveProperty("unknown");
    const save = vi.spyOn(app_setting_service, "save_setting");
    for (const patch of [
      { name: "  " },
      { model_id: "  " },
      { api_key: "  " },
      { api_key: "a\nb" },
      { thinking: { level: "unknown" } },
    ] as JsonRecord[]) {
      expect(() => service.update_model({ model_id: "key", patch })).toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
    for (const patch of [
      { generation: { temperature_custom_enable: true } },
      {
        request: { extra_headers_custom_enable: true, extra_headers: { AUTHORIZATION: "managed" } },
      },
    ] as JsonRecord[]) {
      expect(() => service.update_model({ model_id: "chatgpt", patch })).toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("更新模型只应用白名单字段并重建快照", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({
        agent: { context_window: 288_000, max_output_tokens: 32_000 },
        generation: { temperature: 0.4, temperature_custom_enable: true },
        id: "custom",
        threshold: { input_token_limit: 1024, output_token_limit: 2048 },
        provider: "custom",
      }),
    ]);

    const snapshot = service.update_model({
      model_id: "custom",
      patch: {
        agent: { context_window: 300_000 },
        generation: { top_p_custom_enable: true },
        name: "updated-name",
        threshold: { concurrency_limit: 2 },
      },
    }).snapshot;

    expect(snapshot.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "custom",
          name: "updated-name",
          agent: { context_window: 300_000, max_output_tokens: 32_000 },
          generation: expect.objectContaining({
            temperature: 0.4,
            temperature_custom_enable: true,
            top_p_custom_enable: true,
          }),
          threshold: expect.objectContaining({
            concurrency_limit: 2,
            input_token_limit: 1024,
            output_token_limit: 2048,
          }),
        }),
      ]),
    );
    const edited = snapshot.models.find((model) => model.id === "custom")!;
    edited.threshold.concurrency_limit = 99;
    const saved = read_config_model_records(app_setting_service.read_setting()).find(
      (model) => model.id === "custom",
    );
    expect(saved?.threshold).toMatchObject({ concurrency_limit: 2 });
  });

  it("自动规范化 Agent 容量，且拒绝未知字段不落盘", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({
        id: "custom",
        model_id: "unknown-model",
        agent: { context_window: 0, max_output_tokens: 150_000 },
      }),
    ]);
    service.get_snapshot();
    const context_window = AGENT_COMPACTION_RESERVE_TOKENS + 10_000;

    const snapshot = service.update_model({
      model_id: "custom",
      patch: { agent: { context_window } },
    }).snapshot;
    expect(snapshot.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "custom",
          agent: { context_window, max_output_tokens: 10_000 },
        }),
      ]),
    );
    const reset_snapshot = service.update_model({
      model_id: "custom",
      patch: { agent: { context_window: AGENT_COMPACTION_RESERVE_TOKENS } },
    }).snapshot;
    expect(reset_snapshot.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "custom",
          agent: { context_window: 0, max_output_tokens: 0 },
        }),
      ]),
    );
    const after_reset = app_setting_service.read_setting();

    expect(() =>
      service.update_model({
        model_id: "custom",
        patch: { agent: { context_window: 288_000, unknown: 1 } },
      }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    expect(app_setting_service.read_setting()).toEqual(after_reset);
  });

  it("更新不存在模型或未知字段会返回业务错误", async () => {
    const { service } = await create_model_service([
      create_model({ id: "custom", provider: "custom" }),
    ]);

    expect(() =>
      service.update_model({ model_id: "missing", patch: { name: "updated-name" } }),
    ).toThrow(expect.objectContaining({ code: "model.not_found" }));
    expect(() =>
      service.update_model({ model_id: "custom", patch: { forbidden: "value" } }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    expect(() => service.update_model({ model_id: "custom", patch: { threshold: "bad" } })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });

  it("预设组重排在重新初始化后保留，缺少的预设追加到组尾", async () => {
    const entries = providers.list();
    const list = vi
      .spyOn(providers, "list")
      .mockReturnValue(entries.filter((entry) => entry.provider_id !== "sakura"));
    const { service } = await create_model_service([
      create_model({ id: "b" }),
      create_model({ id: "a" }),
    ]);
    const selection = service.select_model({
      target: "agent",
      model_id: "chatgpt",
    }).model_selection;
    const reordered = service
      .get_snapshot()
      .snapshot.models.filter((model) => model.group === "llm_preset")
      .map((model) => model.id)
      .reverse();
    service.reorder_model({ ordered_model_ids: reordered });
    list.mockReturnValue(entries);
    service.initialize_settings();
    const snapshot = service.get_snapshot().snapshot;
    expect(snapshot.models.map((model) => model.id)).toEqual([...reordered, "sakura", "b", "a"]);
    expect(snapshot.model_selection).toEqual(selection);
  });

  it("重排请求必须完整匹配单个模型分组", async () => {
    const { service } = await create_model_service([
      create_model({ id: "chatgpt", provider: "chatgpt", protocol: "siwc" }),
      create_model({ id: "a", provider: "custom" }),
      create_model({ id: "b", provider: "custom" }),
    ]);

    expect(() => service.reorder_model({ ordered_model_ids: [] })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    expect(() => service.reorder_model({ ordered_model_ids: ["missing", "b"] })).toThrow(
      expect.objectContaining({ code: "model.not_found" }),
    );
    expect(() => service.reorder_model({ ordered_model_ids: ["b", "chatgpt"] })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    expect(() => service.reorder_model({ ordered_model_ids: ["b", "b"] })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });

  it("运行中可保存后续执行的模型选择和思考等级", async () => {
    const { service, runtime_gate } = await create_model_service([
      create_model({ id: "a", provider: "custom" }),
      create_model({ id: "b", provider: "openai" }),
    ]);
    const lease = runtime_gate.begin_runtime("model_test");
    service.select_model({ target: "agent", model_id: "b" });
    service.select_model({ target: "agent", model_id: "b", thinking_level: "HIGH" });
    service.select_model({ target: "agent_batch_translation", model_id: "a" });
    const snapshot = service.get_selection_snapshot();
    expect(snapshot.model_selection).toMatchObject({ agent: "b", agent_batch_translation: "a" });
    expect(snapshot.models.find((model) => model.id === "b")?.thinking_level).toBe("HIGH");
    expect(runtime_gate.modelTest).toBe(true);
    runtime_gate.finish_runtime(lease);
  });

  it("运行中可管理模型配置", async () => {
    const { service, runtime_gate } = await create_model_service([
      create_model({ id: "a", provider: "custom" }),
      create_model({ id: "b", provider: "custom" }),
    ]);
    const lease = runtime_gate.begin_runtime("model_test");
    service.update_model({ model_id: "a", patch: { name: "新名称" } });
    const copied = service.copy_model({ model_id: "a" }).snapshot.models;
    const copied_id = copied[copied.findIndex((model) => model.id === "a") + 1]!.id;
    expect(copied_id).not.toBe("a");
    service.delete_model({ model_id: copied_id });
    service.reorder_model({ ordered_model_ids: ["b", "a"] });
    expect(service.get_selection_snapshot().models.find((model) => model.id === "a")?.name).toBe(
      "新名称",
    );
    runtime_gate.finish_runtime(lease);
  });
  it("保持默认经保存、换模和目录刷新保持不变", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_model({ id: "active", thinking: { level: "HIGH" } }),
    ]);
    service.select_model({ target: "agent", model_id: "active", thinking_level: "DEFAULT" });
    service.update_model({ model_id: "active", patch: { model_id: "unknown-model" } });
    await service.apply_catalog(
      create_pi_model_index([]),
      () => {},
      new AbortController().signal,
      () => {},
    );
    expect(
      read_config_model_records(app_setting_service.read_setting()).find(
        (item) => item.id === "active",
      )?.["thinking"],
    ).toEqual({
      level: "DEFAULT",
    });
    expect(
      service.get_selection_snapshot().models.find((item) => item.id === "active"),
    ).toMatchObject({
      thinking_level: "DEFAULT",
      available_thinking_levels: ["DEFAULT"],
    });
  });
});

describe("ModelService 远端模型能力", () => {
  it("接口测试持有运行占用，配置修改与删除不改变当前请求", async () => {
    const { service, runtime_gate, llm_request } = await create_model_service([
      create_model({ id: "a", provider: "custom", api_key: "first-key" }),
      create_model({ id: "b", provider: "custom" }),
    ]);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    llm_request.mockImplementation(async () => {
      await waiting;
      return {
        cancelled: false,
        timeout: false,
        input_tokens: 1,
        reasoning_tokens: 0,
        output_tokens: 1,
        response_result: "ok",
        response_think: "",
      };
    });
    const test = service.test_model({ model_id: "a" });
    expect(runtime_gate.modelTest).toBe(true);
    await expect(service.test_model({ model_id: "a" })).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    service.update_model({ model_id: "a", patch: { api_key: "changed" } });
    service.delete_model({ model_id: "a" });
    release();
    await expect(test).resolves.toMatchObject({ success: true });
    expect(
      llm_request.mock.calls.map(([request]) => (request.model as JsonRecord).api_key),
    ).toEqual(["first-key"]);
    expect(runtime_gate.modelTest).toBe(false);
  });
});

/** 每个 fixture 自带隔离的 LLM 与进程 Fetch fake。 */
async function create_model_service(models: Array<JsonRecord>) {
  const app_root = await mkdtemp(path.join(tmpdir(), "linguagacha-model-service-"));
  cleanup_roots.push(app_root);
  const paths = new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
  });
  const app_setting_service = new AppSettingService(paths);
  app_setting_service.save_setting({
    models,
  });
  const runtime_gate = new GlobalOperationGate();
  const llm_request = vi.fn<LLMClientPort["request"]>();
  const process_fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", process_fetch);
  const service = new ModelService(
    app_setting_service,
    { request: llm_request },
    runtime_gate,
    catalog,
    providers,
    undefined,
    new ChatGPTAuthService(paths, runtime_gate, vi.fn()),
  );
  service.initialize_settings();
  return {
    app_root,
    paths,
    service,
    app_setting_service,
    runtime_gate,
    llm_request,
    process_fetch,
  };
}

/** 构造可调模型输入，使断言独立于内置预设。 */
function create_model(overrides: Partial<JsonRecord>): JsonRecord {
  return {
    protocol: "openai-completions",
    api_key: "key",
    api_url: "https://api.example/v1",
    generation: {},
    id: "model-1",
    model_id: "full-levels",
    name: "模型",
    request: {
      extra_body: {},
      extra_body_custom_enable: false,
      extra_headers: {},
      extra_headers_custom_enable: false,
    },
    thinking: { level: "OFF" },
    threshold: { input_token_limit: 512, output_token_limit: 4096 },
    provider: "custom",
    ...overrides,
  };
}

/** 以真实响应对象模拟远端模型目录。 */
function json_response(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    status: 200,
  });
}
