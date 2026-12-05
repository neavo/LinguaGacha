import { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { providers } from "../../test/model-provider-fixture";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import * as model_provider from "../../domain/model-provider";
import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import type { LLMClientPort } from "../llm/llm-types";
import { create_pi_model_index, type PiCatalogModel } from "../llm/pi-model-index";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import { GlobalOperationGate } from "../runtime-operation-gate";
import { read_config_provider_records, resolve_model_for_usage } from "./model-config-resolver";
import { ModelService } from "./model-service";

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
  {
    id: "full-levels",
    provider: "openai",
    api: "openai-responses",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_000,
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
];

const catalog = create_pi_model_catalog_fixture(LEVEL_CATALOG);
const cleanup_roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    cleanup_roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

function create_provider_record(overrides: JsonRecord = {}): JsonRecord {
  const models = (overrides["models"] as JsonRecord[] | undefined) ?? [
    {
      id: "model-1",
      model_id: "full-levels",
      thinking: { level: "HIGH" },
      request: { speed_level: "DEFAULT", extra_body: {}, extra_body_custom_enable: false },
    },
  ];
  return {
    id: "prov-1",
    provider: "openai",
    name: "OpenAI",
    protocol: "openai-responses",
    api_url: "https://api.openai.com/v1",
    api_key: "sk-test",
    ...overrides,
    models,
  };
}

async function create_model_service(
  initial_providers: JsonRecord[] | null = [create_provider_record()],
  options: {
    legacy_models?: JsonRecord[];
    selection?: JsonRecord;
    auth?: ChatGPTAuthService;
    acp?: {
      list_models: () => Promise<{ id: string; name: string }[]>;
      get_cached_model_capability: () => undefined;
    };
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "lg-model-service-"));
  cleanup_roots.push(root);
  const path_service = new AppPathService({
    appRoot: root,
    builtinRoot: path.resolve("builtin"),
  });
  const app_setting_service = new AppSettingService(path_service);
  const initial_setting: JsonRecord = {};
  if (options.selection) {
    initial_setting["model_selection"] = options.selection;
  }
  if (initial_providers !== null) {
    initial_setting["providers"] = initial_providers;
  } else if (options.legacy_models !== undefined) {
    initial_setting["models"] = options.legacy_models;
  }
  app_setting_service.save_setting(initial_setting);

  const llm_request = vi.fn<LLMClientPort["request"]>(async () => ({
    response_think: "",
    response_result: '{"0":"ok"}',
    input_tokens: 10,
    reasoning_tokens: 0,
    output_tokens: 5,
    cancelled: false,
    timeout: false,
    usage_complete: false,
  }));
  const runtime_gate = new GlobalOperationGate();
  const service = new ModelService(
    app_setting_service,
    { request: llm_request },
    runtime_gate,
    catalog,
    providers,
    undefined,
    options.auth,
    options.acp,
  );
  return { service, app_setting_service, llm_request, runtime_gate, path_service };
}

describe("ModelService 两层供应商与模型配置管理", () => {
  it("冷启动初始化补齐预设与用户供应商，并将旧扁平配置 1:1 迁移且清理磁盘旧 models 键", async () => {
    const fresh = await create_model_service(null);
    fresh.service.initialize_settings();
    const fresh_snapshot = fresh.service.get_snapshot().snapshot;
    expect(fresh_snapshot.providers.some((p) => p.group === "llm_preset")).toBe(true);
    expect(fresh_snapshot.providers.some((p) => p.group === "llm_user")).toBe(true);
    expect(fresh_snapshot.model_selection.agent).not.toBe("");

    const legacy = await create_model_service(null, {
      legacy_models: [
        {
          id: "legacy-user-1",
          provider: "custom",
          protocol: "openai-completions",
          name: "My Proxy",
          api_url: "https://proxy.example/v1",
          api_key: "sk-1",
          model_id: "gpt-4.1",
        },
      ],
      selection: { agent: "legacy-user-1" },
    });
    legacy.service.initialize_settings();
    const saved = legacy.app_setting_service.read_setting();
    expect(saved["models"]).toBeUndefined();
    const persisted = read_config_provider_records(saved);
    expect(persisted.some((p) => p["name"] === "My Proxy")).toBe(true);
    expect(legacy.service.get_snapshot().snapshot.model_selection.agent).toBe("legacy-user-1");
  });

  it("供应商 CRUD、深拷贝重命名、同组重排与删除保护边界", async () => {
    const { service } = await create_model_service([
      create_provider_record({
        id: "chatgpt",
        provider: "chatgpt",
        name: "ChatGPT",
        protocol: "openai-responses",
        api_url: "",
        api_key: "",
        models: [{ id: "cg-1", model_id: "gpt-6-luna" }],
      }),
      create_provider_record({
        id: "user-a",
        name: "Provider A",
        models: [
          { id: "m-a1", model_id: "full-levels" },
          { id: "m-a2", model_id: "low-only" },
        ],
      }),
    ]);

    // 仅允许新增 llm_user 模板，禁止新增 llm_preset
    expect(() => service.add_provider({ provider: "chatgpt" })).toThrow();
    const added = service.add_provider({ provider: "custom" }).snapshot;
    const custom_provider = added.providers.find((p) => p.provider === "custom")!;
    expect(custom_provider.models).toHaveLength(1);

    // 复制供应商为新供应商和全部子模型生成全新 UUID，插在源供应商后一位
    const copied = service.copy_provider({ provider_id: "user-a" }).snapshot;
    const source_index = copied.providers.findIndex((p) => p.id === "user-a");
    const copy = copied.providers[source_index + 1]!;
    expect(copy.name).toBe("Provider A_2");
    expect(copy.id).not.toBe("user-a");
    expect(copy.models.map((m) => m.model_id)).toEqual(["full-levels", "low-only"]);
    expect(copy.models.map((m) => m.id)).not.toEqual(["m-a1", "m-a2"]);

    // 组内重排校验完整覆盖且无重复
    const user_ids = copied.providers.filter((p) => p.group === "llm_user").map((p) => p.id);
    expect(() => service.reorder_providers({ ordered_provider_ids: [user_ids[0]!] })).toThrow();
    const reversed = [...user_ids].reverse();
    const reordered = service.reorder_providers({ ordered_provider_ids: reversed }).snapshot;
    expect(reordered.providers.filter((p) => p.group === "llm_user").map((p) => p.id)).toEqual(
      reversed,
    );

    // 供应商内模型重排校验完整覆盖且无重复
    expect(() =>
      service.reorder_provider_models({ provider_id: "user-a", ordered_ids: ["m-a1"] }),
    ).toThrow();
    expect(() =>
      service.reorder_provider_models({ provider_id: "user-a", ordered_ids: ["m-a1", "m-a1"] }),
    ).toThrow();
    const reordered_models = service.reorder_provider_models({
      provider_id: "user-a",
      ordered_ids: ["m-a2", "m-a1"],
    }).snapshot;
    expect(
      reordered_models.providers.find((p) => p.id === "user-a")!.models.map((m) => m.id),
    ).toEqual(["m-a2", "m-a1"]);

    // 选中 user-a 旗下模型后删除 user-a，主控回退到剩余用户供应商首个模型，子用途置 null
    service.select_model({ target: "agent", entry_id: "m-a1" });
    service.select_model({ target: "agent_batch_translation", entry_id: "m-a2" });
    const after_delete = service.delete_provider({ provider_id: "user-a" }).snapshot;
    expect(after_delete.providers.some((p) => p.id === "user-a")).toBe(false);
    expect(after_delete.model_selection.agent).not.toBe("m-a1");
    expect(after_delete.model_selection.agent_batch_translation).toBeNull();

    // 禁删预设与最后一个用户供应商
    expect(() => service.delete_provider({ provider_id: "chatgpt" })).toThrow();
    service.delete_provider({ provider_id: copy.id });
    expect(() => service.delete_provider({ provider_id: custom_provider.id })).toThrow();
  });

  it("更新供应商协议时自动更新等价默认 URL 并联动校准全部子模型速度与能力", async () => {
    const custom_rule = providers.resolve("custom");
    const { service } = await create_model_service([
      create_provider_record({
        id: "prov-custom",
        provider: "custom",
        protocol: "openai-responses",
        api_url: custom_rule.urls["openai-responses"]!,
        models: [
          {
            id: "m-1",
            model_id: "full-levels",
            thinking: { level: "MAX" },
            request: { speed_level: "FAST", extra_body: {}, extra_body_custom_enable: false },
          },
          {
            id: "m-2",
            model_id: "high-only",
            thinking: { level: "HIGH" },
            request: { speed_level: "ULTRAFAST", extra_body: {}, extra_body_custom_enable: false },
          },
        ],
      }),
    ]);

    const updated = service.update_provider({
      provider_id: "prov-custom",
      patch: { protocol: "anthropic-messages" },
    }).snapshot;
    const target = updated.providers[0]!;
    expect(target.protocol).toBe("anthropic-messages");
    expect(target.api_url).toBe(custom_rule.urls["anthropic-messages"]);
    expect(target.models.every((m) => m.request.speed_level === "DEFAULT")).toBe(true);
    expect(target.models.every((m) => m.available_thinking_levels.includes(m.thinking.level))).toBe(
      true,
    );

    // 接口地址拒绝空白，合法地址自动裁剪落盘
    expect(() =>
      service.update_provider({ provider_id: "prov-custom", patch: { api_url: "   " } }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    const trimmed = service.update_provider({
      provider_id: "prov-custom",
      patch: { api_url: "  https://proxy.example/v1  " },
    }).snapshot;
    expect(trimmed.providers[0]!.api_url).toBe("https://proxy.example/v1");
  });

  it("ChatGPT 校验：模型级拦保留请求头与自定义采样，供应商级拦连接修改；登出完整重置", async () => {
    const auth = {
      logout: vi.fn(async (on_cleared: (snapshot: unknown) => unknown) =>
        on_cleared({ instance_id: "i", revision: 1, connected: false, email: null, login: null }),
      ),
    } as unknown as ChatGPTAuthService;

    const { service } = await create_model_service(
      [
        create_provider_record({
          id: "chatgpt",
          provider: "chatgpt",
          name: "ChatGPT",
          protocol: "openai-responses",
          api_url: "",
          api_key: "",
          models: [
            { id: "cg-1", model_id: "gpt-6-luna" },
            { id: "cg-2", model_id: "full-levels" },
          ],
        }),
      ],
      {
        auth,
        selection: { agent: "cg-2", agent_media: "cg-1" },
      },
    );

    // 供应商级拒绝修改密钥与预设名称，模型级拒绝保留请求头与自定义采样参数
    for (const patch of [{ api_key: "sk-x" }, { name: "Renamed" }]) {
      expect(() => service.update_provider({ provider_id: "chatgpt", patch })).toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
    for (const patch of [
      {
        request: {
          extra_headers_custom_enable: true,
          extra_headers: { Authorization: "Bearer x" },
        },
      },
      { generation: { temperature_custom_enable: true } },
    ]) {
      expect(() =>
        service.update_provider_model({ provider_id: "chatgpt", id: "cg-1", patch }),
      ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    }

    // 登出后恢复默认单模型，主控平滑重指新默认模型 UUID，子用途置 null
    const logout_result = await service.logout_chatgpt();
    const chatgpt = logout_result.models.providers.find((p) => p.id === "chatgpt")!;
    expect(chatgpt.models).toHaveLength(1);
    expect(chatgpt.models[0]!.id).not.toBe("cg-1");
    expect(chatgpt.models[0]!.id).not.toBe("cg-2");
    expect(logout_result.models.model_selection.agent).toBe(chatgpt.models[0]!.id);
    expect(logout_result.models.model_selection.agent_media).toBeNull();
  });

  it("模型批量追加去重、全模型改 model_id 判重与能力重算、禁止删最后一个及安全回退", async () => {
    const { service } = await create_model_service([
      create_provider_record({
        id: "prov-1",
        models: [{ id: "m-1", model_id: "full-levels", thinking: { level: "MAX" } }],
      }),
    ]);

    // 批量追加：自动跳过已存在的 full-levels，净新增 low-only 与 high-only
    const after_add = service.add_provider_models({
      provider_id: "prov-1",
      model_ids: ["full-levels", " low-only ", "low-only", "high-only"],
    }).snapshot;
    const prov = after_add.providers[0]!;
    expect(prov.models.map((m) => m.model_id)).toEqual(["full-levels", "low-only", "high-only"]);
    // 新增模型按能力目录收敛思考等级（low-only 不支持 HIGH，收敛到 LOW）
    expect(prov.models[1]!.thinking.level).toBe("LOW");

    // 全部已存在时拒绝
    expect(() =>
      service.add_provider_models({ provider_id: "prov-1", model_ids: ["low-only"] }),
    ).toThrow();

    // 修改 model_id：同供应商撞名拒绝，改名成功时立即重算思考等级
    const m1_id = prov.models[0]!.id;
    const m2_id = prov.models[1]!.id;
    expect(() =>
      service.update_provider_model({
        provider_id: "prov-1",
        id: m1_id,
        patch: { model_id: "low-only" },
      }),
    ).toThrow();
    const after_rename = service.update_provider_model({
      provider_id: "prov-1",
      id: m1_id,
      patch: { model_id: "renamed-plain-model" },
    }).snapshot;
    expect(after_rename.providers[0]!.models[0]!.model_id).toBe("renamed-plain-model");
    expect(after_rename.providers[0]!.models[0]!.thinking.level).toBe("DEFAULT");

    // Agent 容量自动压缩预留校验
    const after_agent = service.update_provider_model({
      provider_id: "prov-1",
      id: m1_id,
      patch: {
        agent: {
          context_window: AGENT_COMPACTION_RESERVE_TOKENS + 10_000,
          max_output_tokens: 50_000,
        },
      },
    }).snapshot;
    expect(after_agent.providers[0]!.models[0]!.agent.max_output_tokens).toBe(10_000);

    // 删除在役主控模型优先回退到同供应商剩余首个模型；最后 1 个模型禁止删除
    service.select_model({ target: "agent", entry_id: m1_id });
    service.select_model({ target: "agent_media", entry_id: m1_id });
    const after_del_1 = service.delete_provider_model({
      provider_id: "prov-1",
      id: m1_id,
    }).snapshot;
    expect(after_del_1.model_selection.agent).toBe(m2_id);
    expect(after_del_1.model_selection.agent_media).toBeNull();

    service.delete_provider_model({ provider_id: "prov-1", id: m2_id });
    const last_id = service.get_snapshot().snapshot.providers[0]!.models[0]!.id;
    expect(() => service.delete_provider_model({ provider_id: "prov-1", id: last_id })).toThrow();
  });

  it("选模接口与窄快照按供应商实例输出非敏感摘要，且同时支持修改思考等级", async () => {
    const { service } = await create_model_service([
      create_provider_record({
        id: "prov-1",
        name: "My OpenAI",
        api_key: "secret-key",
        models: [
          { id: "m-1", model_id: "full-levels", thinking: { level: "LOW" } },
          { id: "m-2", model_id: "low-only", thinking: { level: "LOW" } },
        ],
      }),
    ]);
    const selected = service.select_model({
      target: "agent",
      entry_id: "m-1",
      thinking_level: "XHIGH",
    });
    expect(selected.model_selection.agent).toBe("m-1");
    expect(selected.providers).toMatchObject([
      { id: "prov-1", group: "llm_user", name: "My OpenAI" },
    ]);
    expect(selected.models.find((m) => m.id === "m-1")).toMatchObject({
      provider_id: "prov-1",
      provider_name: "My OpenAI",
      model_id: "full-levels",
      thinking_level: "XHIGH",
    });
    expect(selected.models[0]).not.toHaveProperty("api_key");
    // 不支持的思考等级拒绝
    expect(() =>
      service.select_model({ target: "agent", entry_id: "m-2", thinking_level: "MAX" }),
    ).toThrow();
  });

  it("list_available_models 与 test_provider_model 均基于供应商连接 + 目标模型执行", async () => {
    const fetch_mock = vi.fn(async () =>
      Response.json({ data: [{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }] }),
    );
    vi.stubGlobal("fetch", fetch_mock);
    const { service, llm_request } = await create_model_service([
      create_provider_record({
        id: "prov-1",
        api_key: "sk-live",
        models: [
          {
            id: "m-1",
            model_id: "full-levels",
            request: { extra_headers: { "X-Env": "test" }, extra_headers_custom_enable: true },
          },
        ],
      }),
    ]);

    const listed = await service.list_available_models({ provider_id: "prov-1" });
    expect(listed.models).toEqual([
      { id: "gpt-4.1", name: "gpt-4.1" },
      { id: "gpt-4.1-mini", name: "gpt-4.1-mini" },
    ]);

    const test_res = await service.test_provider_model({ provider_id: "prov-1", id: "m-1" });
    expect(test_res.success).toBe(true);
    expect(llm_request).toHaveBeenCalledOnce();
    const req_model = llm_request.mock.calls[0]![0].model;
    expect(req_model).toMatchObject({
      id: "m-1",
      provider_id: "prov-1",
      api_key: "sk-live",
      model_id: "full-levels",
      request: { extra_headers: { "X-Env": "test" }, extra_headers_custom_enable: true },
    });
  });

  it("目录热更新双层遍历所有供应商子模型并仅在发生变更时写盘", async () => {
    const { service, app_setting_service } = await create_model_service([
      create_provider_record({
        id: "prov-1",
        models: [{ id: "m-1", model_id: "full-levels", thinking: { level: "MAX" } }],
      }),
    ]);
    const save_spy = vi.spyOn(app_setting_service, "save_setting");
    const commit = vi.fn();
    const publish = vi.fn();
    const downgraded_catalog = create_pi_model_index([
      {
        id: "full-levels",
        provider: "openai",
        api: "openai-responses",
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 8_000,
      },
    ]);
    await service.apply_catalog(downgraded_catalog, commit, new AbortController().signal, publish);
    expect(commit).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(save_spy).toHaveBeenCalledOnce();
    const resolved = resolve_model_for_usage(
      app_setting_service.read_setting(),
      "agent",
      providers,
    );
    expect(resolved?.thinking.level).toBe("DEFAULT");
    // 相同目录再次应用时不触发多余写盘。
    await service.apply_catalog(downgraded_catalog, commit, new AbortController().signal, publish);
    expect(save_spy).toHaveBeenCalledTimes(1);
  });

  it("暂下架的 Antigravity 在启动时自动重置模型槽位、隐藏于选模快照并拒绝管理操作，但放行同组排序", async () => {
    const { service, app_setting_service } = await create_model_service(
      [
        create_provider_record({
          id: "antigravity",
          provider: "antigravity",
          name: "Antigravity",
          protocol: "antigravity-acp",
          api_url: "",
          api_key: "",
          models: [{ id: "ag-1", model_id: "gemini-4-hydrogen" }],
        }),
        create_provider_record({
          id: "sakura",
          provider: "sakura",
          name: "Sakura",
          protocol: "openai-completions",
          api_url: "http://localhost:8080/v1",
          api_key: "no_key_required",
          models: [{ id: "sakura-1", model_id: "sakura-14b" }],
        }),
        create_provider_record({
          id: "user-1",
          provider: "openai",
          name: "OpenAI",
          protocol: "openai-responses",
          api_url: "https://api.openai.com/v1",
          api_key: "sk-user",
          models: [{ id: "user-m1", model_id: "gpt-4.1" }],
        }),
      ],
      {
        selection: {
          agent: "ag-1",
          agent_batch_translation: "ag-1",
          agent_media: null,
          agent_search: "exa",
        },
      },
    );

    service.initialize_settings();

    // 启动自动重置：主控优先回退用户供应商首项，可跟随槽位回退 null，并记录受影响槽位。
    expect(service.get_startup_reset_usages()).toEqual(["agent", "agent_batch_translation"]);
    const selection_snapshot = service.get_selection_snapshot();
    expect(selection_snapshot.model_selection).toEqual({
      agent: "user-m1",
      agent_batch_translation: null,
      agent_media: null,
      agent_search: "exa",
    });
    expect(app_setting_service.read_setting()["model_selection"]).toEqual(
      selection_snapshot.model_selection,
    );
    expect(selection_snapshot.providers.some((item) => item.id === "antigravity")).toBe(false);
    expect(selection_snapshot.models.some((item) => item.id === "ag-1")).toBe(false);

    service.dismiss_startup_reset_usages();
    expect(service.get_startup_reset_usages()).toEqual([]);

    // 3 个唯一守卫入口分别拒绝选模、供应商管理与远端模型拉取，但放行同组预设排序。
    expect(() => service.select_model({ target: "agent", entry_id: "ag-1" })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    expect(() =>
      service.update_provider({ provider_id: "antigravity", patch: { name: "Antigravity" } }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    await expect(
      service.list_available_models({ provider_id: "antigravity" }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    const preset_ids = service
      .get_snapshot()
      .snapshot.providers.filter((item) => item.group === "llm_preset")
      .map((item) => item.id)
      .reverse();
    const reordered = service.reorder_providers({ ordered_provider_ids: preset_ids });
    expect(
      reordered.snapshot.providers
        .filter((item) => item.group === "llm_preset")
        .map((item) => item.id),
    ).toEqual(preset_ids);
  });

  it("搜索供应商密钥更新、重排与选择正常工作", async () => {
    const { service } = await create_model_service();
    const initial = service.get_snapshot().snapshot;
    const reversed = initial.search_models.map((s) => s.id).reverse();
    service.reorder_search_models({ ordered_ids: reversed });
    service.update_search_model({ id: "exa", patch: { api_key: " search-key " } });
    const selected = service.select_model({ target: "agent_search", entry_id: "exa" });
    expect(selected.model_selection.agent_search).toBe("exa");
    expect(selected.search_models.map((s) => s.id)).toEqual(reversed);
  });

  it("ACP 模式拒绝手动修改并发与 RPM，仍允许调整切块阈值", async () => {
    const unsuspended = vi.spyOn(model_provider, "is_provider_suspended").mockReturnValue(false);
    try {
      const { service } = await create_model_service(
        [
          {
            id: "antigravity",
            provider: "antigravity",
            name: "",
            protocol: "antigravity-acp",
            api_url: "",
            api_key: "",
            models: [{ id: "ag-1", model_id: "gemini-4-hydrogen" }],
          },
        ],
        { acp: { list_models: async () => [], get_cached_model_capability: () => undefined } },
      );
      for (const threshold of [{ concurrency_limit: 4 }, { rpm_limit: 30 }]) {
        expect(() =>
          service.update_provider_model({
            provider_id: "antigravity",
            id: "ag-1",
            patch: { threshold },
          }),
        ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
      }
      const updated = service.update_provider_model({
        provider_id: "antigravity",
        id: "ag-1",
        patch: { threshold: { input_token_limit: 1024 } },
      });
      expect(
        updated.snapshot.providers.find((p) => p.id === "antigravity")?.models[0]?.threshold,
      ).toMatchObject({ input_token_limit: 1024, concurrency_limit: 0, rpm_limit: 0 });
    } finally {
      unsuspended.mockRestore();
    }
  });
});
