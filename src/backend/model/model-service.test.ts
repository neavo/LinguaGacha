import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { NO_KEY_REQUIRED } from "../../domain/model";
import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import { providers } from "../../test/model-provider-fixture";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import type { LLMClientPort } from "../llm/llm-types";
import { create_pi_model_index, type PiCatalogModel } from "../llm/pi-model-index";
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

function create_provider(overrides: JsonRecord = {}): JsonRecord {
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
  initial_providers: JsonRecord[] | null = [create_provider()],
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
  const paths = new AppPathService({ appRoot: root, builtinRoot: path.resolve("builtin") });
  const settings = new AppSettingService(paths);
  const init: JsonRecord = {};
  if (options.selection) init["model_selection"] = options.selection;
  if (initial_providers !== null) init["providers"] = initial_providers;
  else if (options.legacy_models !== undefined) init["models"] = options.legacy_models;
  settings.save_setting(init);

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
  const service = new ModelService(
    settings,
    { request: llm_request },
    new GlobalOperationGate(),
    catalog,
    providers,
    undefined,
    options.auth,
    options.acp,
  );
  return { service, settings, llm_request };
}

describe("ModelService 两层供应商与模型配置管理", () => {
  it("冷启动初始化补齐预设与用户供应商，旧扁平 models 1:1 迁移并清理旧键", async () => {
    const fresh = await create_model_service(null);
    fresh.service.initialize_settings();
    const snap = fresh.service.get_snapshot().snapshot;
    expect(snap.providers.some((p) => p.group === "llm_preset")).toBe(true);
    expect(snap.providers.some((p) => p.group === "llm_user")).toBe(true);
    expect(snap.model_selection.agent).not.toBe("");

    const legacy = await create_model_service(null, {
      legacy_models: [
        {
          id: "legacy-1",
          provider: "custom",
          protocol: "openai-completions",
          name: "My Proxy",
          api_url: "https://proxy.example/v1",
          api_key: "sk-1",
          model_id: "gpt-4.1",
        },
      ],
      selection: { agent: "legacy-1", agent_search: "deepseek" },
    });
    legacy.service.initialize_settings();
    expect(legacy.service.get_snapshot().snapshot.model_selection.agent_search).toBeNull(); // 未配密钥的旧搜索选择启动即收口
    const saved = legacy.settings.read_setting();
    expect(saved["models"]).toBeUndefined();
    expect(read_config_provider_records(saved).some((p) => p["name"] === "My Proxy")).toBe(true);
    expect(legacy.service.get_snapshot().snapshot.model_selection.agent).toBe("legacy-1");
  });

  it("供应商 CRUD、深拷贝、组内/模型重排、协议切换联动校准与删除保护", async () => {
    const custom_rule = providers.resolve("custom");
    const { service } = await create_model_service([
      create_provider({
        id: "chatgpt",
        provider: "chatgpt",
        name: "ChatGPT",
        api_url: "",
        api_key: "",
        models: [{ id: "cg-1", model_id: "gpt-6-luna" }],
      }),
      create_provider({
        id: "user-a",
        provider: "custom",
        name: "Provider A",
        api_url: custom_rule.urls["openai-responses"]!,
        models: [
          {
            id: "m-a1",
            model_id: "full-levels",
            thinking: { level: "MAX" },
            request: { speed_level: "FAST", extra_body: {}, extra_body_custom_enable: false },
          },
          {
            id: "m-a2",
            model_id: "high-only",
            thinking: { level: "HIGH" },
            request: { speed_level: "ULTRAFAST", extra_body: {}, extra_body_custom_enable: false },
          },
        ],
      }),
    ]);

    expect(() => service.add_provider({ provider: "chatgpt" })).toThrow();
    const sakura_a = service.add_provider({ provider: "sakura" }).snapshot.providers.at(-1)!.id;
    const sakura_b = service.add_provider({ provider: "sakura" }).snapshot.providers.at(-1)!.id;
    expect(sakura_a).not.toBe(sakura_b);
    service.delete_provider({ provider_id: sakura_a });
    service.delete_provider({ provider_id: sakura_b });
    const custom_p = service.add_provider({ provider: "custom" }).snapshot.providers.at(-1)!;

    const copied = service.copy_provider({ provider_id: "user-a" }).snapshot;
    const copy = copied.providers[copied.providers.findIndex((p) => p.id === "user-a") + 1]!;
    expect(copy.name).toBe("Provider A_2");
    expect(copy.models.map((m) => m.id)).not.toEqual(["m-a1", "m-a2"]);

    // 切换协议自动更新默认 URL 并校准子模型速度与思考等级；地址拒绝空白且自动裁剪
    const switched = service
      .update_provider({ provider_id: "user-a", patch: { protocol: "anthropic-messages" } })
      .snapshot.providers.find((p) => p.id === "user-a")!;
    expect(switched.api_url).toBe(custom_rule.urls["anthropic-messages"]);
    expect(switched.models.every((m) => m.request.speed_level === "DEFAULT")).toBe(true);
    expect(() =>
      service.update_provider({ provider_id: "user-a", patch: { api_url: "   " } }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    expect(
      service
        .update_provider({ provider_id: "user-a", patch: { api_url: "  https://p.example/v1  " } })
        .snapshot.providers.find((p) => p.id === "user-a")!.api_url,
    ).toBe("https://p.example/v1");

    // 供应商与子模型重排校验完整性
    const user_ids = copied.providers.filter((p) => p.group === "llm_user").map((p) => p.id);
    expect(() => service.reorder_providers({ ordered_provider_ids: [user_ids[0]!] })).toThrow();
    const reversed = [...user_ids].reverse();
    expect(
      service
        .reorder_providers({ ordered_provider_ids: reversed })
        .snapshot.providers.filter((p) => p.group === "llm_user")
        .map((p) => p.id),
    ).toEqual(reversed);
    expect(() =>
      service.reorder_provider_models({ provider_id: "user-a", ordered_ids: ["m-a1", "m-a1"] }),
    ).toThrow();
    expect(
      service
        .reorder_provider_models({ provider_id: "user-a", ordered_ids: ["m-a2", "m-a1"] })
        .snapshot.providers.find((p) => p.id === "user-a")!
        .models.map((m) => m.id),
    ).toEqual(["m-a2", "m-a1"]);

    // 删除在役供应商：主控回退，子用途置 null；禁删预设与最后一个用户供应商
    service.select_model({ target: "agent", entry_id: "m-a1" });
    service.select_model({ target: "agent_batch_translation", entry_id: "m-a2" });
    const after_del = service.delete_provider({ provider_id: "user-a" }).snapshot;
    expect(after_del.model_selection.agent).not.toBe("m-a1");
    expect(after_del.model_selection.agent_batch_translation).toBeNull();
    expect(() => service.delete_provider({ provider_id: "chatgpt" })).toThrow();
    service.delete_provider({ provider_id: copy.id });
    expect(() => service.delete_provider({ provider_id: custom_p.id })).toThrow();
  });

  it("模型批量追加去重、改名重算、容量预留、删除回退、选模摘要与搜索供应商管理", async () => {
    const { service } = await create_model_service([
      create_provider({
        id: "prov-1",
        name: "My OpenAI",
        api_key: "secret-key",
        models: [{ id: "m-1", model_id: "full-levels", thinking: { level: "MAX" } }],
      }),
    ]);

    const added = service.add_provider_models({
      provider_id: "prov-1",
      model_ids: ["full-levels", " low-only ", "low-only", "high-only"],
    }).snapshot.providers[0]!;
    expect(added.models.map((m) => m.model_id)).toEqual(["full-levels", "low-only", "high-only"]);
    expect(added.models[1]!.thinking.level).toBe("LOW");
    expect(() =>
      service.add_provider_models({ provider_id: "prov-1", model_ids: ["low-only"] }),
    ).toThrow();

    const [m1, m2] = added.models;
    const selected = service.select_model({
      target: "agent",
      entry_id: m1!.id,
      thinking_level: "XHIGH",
    });
    expect(selected.models.find((m) => m.id === m1!.id)).toMatchObject({
      provider_name: "My OpenAI",
      thinking_level: "XHIGH",
    });
    expect(selected.models[0]).not.toHaveProperty("api_key");
    expect(() =>
      service.select_model({ target: "agent", entry_id: m2!.id, thinking_level: "MAX" }),
    ).toThrow();

    expect(() =>
      service.update_provider_model({
        provider_id: "prov-1",
        id: m1!.id,
        patch: { model_id: "low-only" },
      }),
    ).toThrow();
    const renamed = service.update_provider_model({
      provider_id: "prov-1",
      id: m1!.id,
      patch: {
        model_id: "renamed-plain",
        agent: {
          context_window: AGENT_COMPACTION_RESERVE_TOKENS + 10_000,
          max_output_tokens: 50_000,
        },
      },
    }).snapshot.providers[0]!.models[0]!;
    expect(renamed).toMatchObject({
      model_id: "renamed-plain",
      thinking: { level: "DEFAULT" },
      agent: { max_output_tokens: 10_000 },
    });

    service.select_model({ target: "agent_media", entry_id: m1!.id });
    const after_del = service.delete_provider_model({ provider_id: "prov-1", id: m1!.id }).snapshot;
    expect(after_del.model_selection).toMatchObject({ agent: m2!.id, agent_media: null });
    service.delete_provider_model({ provider_id: "prov-1", id: m2!.id });
    expect(() =>
      service.delete_provider_model({
        provider_id: "prov-1",
        id: service.get_snapshot().snapshot.providers[0]!.models[0]!.id,
      }),
    ).toThrow();

    // 搜索模型默认未设置且未配密钥禁选；首次配密钥自动选中但不抢占已有选择；重置或回写占位符时置回未设置。
    expect(service.get_snapshot().snapshot.model_selection.agent_search).toBeNull();
    expect(() => service.select_model({ target: "agent_search", entry_id: "exa" })).toThrow();
    const reversed = service
      .get_snapshot()
      .snapshot.search_models.map((s) => s.id)
      .reverse();
    service.reorder_search_models({ ordered_ids: reversed });
    expect(
      service.update_search_model({ id: "exa", patch: { api_key: " search-key " } }).snapshot
        .model_selection.agent_search,
    ).toBe("exa");
    expect(
      service.update_search_model({ id: "tavily", patch: { api_key: "tavily-key" } }).snapshot
        .model_selection.agent_search,
    ).toBe("exa");
    const search_sel = service.select_model({ target: "agent_search", entry_id: "tavily" });
    expect(search_sel.model_selection.agent_search).toBe("tavily");
    expect(search_sel.search_models.map((s) => s.id)).toEqual(reversed);
    expect(search_sel.search_models.find((s) => s.id === "exa")?.configured).toBe(true);
    expect(
      service.reset_search_model({ id: "tavily" }).snapshot.model_selection.agent_search,
    ).toBeNull();
    expect(
      service.select_model({ target: "agent_search", entry_id: "exa" }).model_selection
        .agent_search,
    ).toBe("exa");
    expect(
      service.select_model({ target: "agent_search", entry_id: null }).model_selection.agent_search,
    ).toBeNull();
    expect(
      service.get_snapshot().snapshot.search_models.find((s) => s.id === "exa")?.configured,
    ).toBe(true);
    service.select_model({ target: "agent_search", entry_id: "exa" });
    expect(
      service.update_search_model({ id: "exa", patch: { api_key: NO_KEY_REQUIRED } }).snapshot
        .model_selection.agent_search,
    ).toBeNull();
  });

  it("ChatGPT 与 ACP 拦截受限字段修改，允许 ACP 切块阈值；ChatGPT 登出重置默认模型", async () => {
    const auth = {
      logout: vi.fn(async (on_cleared: (s: unknown) => unknown) =>
        on_cleared({ instance_id: "i", revision: 1, connected: false, email: null, login: null }),
      ),
    } as unknown as ChatGPTAuthService;
    const { service } = await create_model_service(
      [
        create_provider({
          id: "antigravity",
          provider: "antigravity",
          name: "",
          protocol: "antigravity-acp",
          api_url: "",
          api_key: "",
          models: [{ id: "ag-1", model_id: "gemini-4-hydrogen" }],
        }),
        create_provider({
          id: "chatgpt",
          provider: "chatgpt",
          name: "ChatGPT",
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
        acp: { list_models: async () => [], get_cached_model_capability: () => undefined },
      },
    );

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
      { threshold: { output_token_limit: 512 } },
    ]) {
      expect(() =>
        service.update_provider_model({ provider_id: "chatgpt", id: "cg-1", patch }),
      ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    }
    for (const patch of [
      { threshold: { concurrency_limit: 4 } },
      { threshold: { rpm_limit: 30 } },
      { threshold: { output_token_limit: 512 } },
      { generation: { temperature_custom_enable: true } },
    ]) {
      expect(() =>
        service.update_provider_model({ provider_id: "antigravity", id: "ag-1", patch }),
      ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    }
    expect(
      service
        .update_provider_model({
          provider_id: "antigravity",
          id: "ag-1",
          patch: { threshold: { input_token_limit: 1024 } },
        })
        .snapshot.providers.find((p) => p.id === "antigravity")?.models[0]?.threshold,
    ).toMatchObject({
      input_token_limit: 1024,
      output_token_limit: 0,
      concurrency_limit: 0,
      rpm_limit: 0,
    });

    const logout = await service.logout_chatgpt();
    const chatgpt = logout.models.providers.find((p) => p.id === "chatgpt")!;
    expect(chatgpt.models).toHaveLength(1);
    expect(logout.models.model_selection).toMatchObject({
      agent: chatgpt.models[0]!.id,
      agent_media: null,
    });
  });

  it("远端模型列表、模型连通测试与目录热更新按需写盘正常工作", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ data: [{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }] })),
    );
    const { service, settings, llm_request } = await create_model_service([
      create_provider({
        id: "prov-1",
        api_key: "sk-live",
        models: [
          {
            id: "m-1",
            model_id: "full-levels",
            thinking: { level: "MAX" },
            request: { extra_headers: { "X-Env": "test" }, extra_headers_custom_enable: true },
          },
        ],
      }),
    ]);

    expect((await service.list_available_models({ provider_id: "prov-1" })).models).toEqual([
      { id: "gpt-4.1", name: "gpt-4.1" },
      { id: "gpt-4.1-mini", name: "gpt-4.1-mini" },
    ]);
    expect((await service.test_provider_model({ provider_id: "prov-1", id: "m-1" })).success).toBe(
      true,
    );
    expect(llm_request.mock.calls[0]![0].model).toMatchObject({
      id: "m-1",
      provider_id: "prov-1",
      api_key: "sk-live",
      request: { extra_headers: { "X-Env": "test" }, extra_headers_custom_enable: true },
    });

    const save_spy = vi.spyOn(settings, "save_setting");
    const commit = vi.fn();
    const publish = vi.fn();
    const downgraded = create_pi_model_index([
      {
        id: "full-levels",
        provider: "openai",
        api: "openai-responses",
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 8_000,
      },
    ]);
    await service.apply_catalog(downgraded, commit, new AbortController().signal, publish);
    expect(commit).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(save_spy).toHaveBeenCalledOnce();
    expect(
      resolve_model_for_usage(settings.read_setting(), "agent", providers)?.thinking.level,
    ).toBe("DEFAULT");
    await service.apply_catalog(downgraded, commit, new AbortController().signal, publish);
    expect(save_spy).toHaveBeenCalledTimes(1);
  });
});
