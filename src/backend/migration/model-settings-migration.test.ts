import { expect, it } from "vitest";
import type { JsonRecord } from "../../domain/json";
import { NO_KEY_REQUIRED, NO_MODEL_REQUIRED, get_provider_display_name } from "../../domain/model";
import { providers } from "../../test/model-provider-fixture";
import { migrate_model_settings } from "./model-settings-migration";

/** 为测试分配可复现的 ID。 */
function migrate_legacy(records: JsonRecord[], selection: JsonRecord = {}) {
  let count = 0;
  return migrate_model_settings(
    undefined,
    records,
    selection,
    () => `new-${++count}`,
    "ZH",
    providers,
  );
}

it.each([
  [
    "copy",
    "OpenAIResponses",
    "https://ark.cn-beijing.volces.com/api/v3",
    "volcengine",
    "openai-responses",
  ],
  [
    "preset-openai",
    "OpenAI",
    "https://opencode.ai/ZEN/GO/v1/chat/completions",
    "opencode-go",
    "openai-completions",
  ],
  ["copy", "Google", "https://opencode.ai/zen/v1", "opencode", "google-generative-ai"],
  ["preset-deepseek", "OpenAIResponses", "", "openai", "openai-responses"],
  ["copy", "OpenAI", "https://api.deepseek.com/v1", "deepseek", "openai-completions"],
  [
    "copy",
    "OpenAIResponses",
    "https://api.mistral.ai/v1/responses",
    "mistral",
    "mistral-conversations",
  ],
] as const)(
  "按旧配置 %s %s %s 的请求目的地采用目录地址",
  (id, api_format, api_url, provider, protocol) => {
    const { providers: migrated } = migrate_legacy([{ id, api_format, api_url, api_key: "key" }]);
    expect(migrated).toMatchObject([
      {
        provider,
        protocol,
        api_url: providers.resolve(provider).urls[protocol],
        models: [{ id }],
      },
    ]);
  },
);

it.each([
  ["preset-openai", "OpenAI", "https://proxy.example/v1", "openai", "openai-completions"],
  [
    "copy",
    "Google",
    "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1",
    "google-vertex",
    "google-vertex",
  ],
  [
    "copy",
    "OpenAIResponses",
    "https://api.mistral.ai/proxy/v1/responses",
    "custom",
    "openai-responses",
  ],
  ["copy", "OpenAIResponses", "https://openrouter.ai/api/v1", "custom", "openai-responses"],
  ["copy", "OpenAI", "https://opencode.ai/zen/go/v1?x=1", "custom", "openai-completions"],
])("保留旧配置 %s %s 的部署地址 %s", (id, api_format, api_url, provider, protocol) => {
  const { providers: migrated } = migrate_legacy([{ id, api_format, api_url }]);
  expect(migrated).toMatchObject([{ provider, protocol, api_url, models: [{ id }] }]);
});

it("清理未启用模板，保留用途选择与启用了请求扩展的备用模型并将 extra_headers 归属单模型", () => {
  const template = {
    api_format: "OpenAI",
    type: "CUSTOM_OPENAI",
    api_url: "https://api.openai.com/v1",
    api_key: NO_KEY_REQUIRED,
  };
  const request = { extra_headers_custom_enable: true, extra_headers: { Authorization: "test" } };
  const { providers: migrated } = migrate_legacy(
    [
      { ...template, id: "idle" },
      { ...template, id: "" },
      { id: "preset-siliconflow", api_url: "https://api.siliconflow.cn/v1" },
      { ...template, id: "backup", request },
      { ...template, id: "active" },
      {
        id: "preset-google",
        api_format: "Google",
        api_url: "https://generativelanguage.googleapis.com",
      },
      { id: "preset-deepseek", api_format: "OpenAIResponses", api_url: "" },
    ],
    {
      translation: "preset-google",
      agent_batch_translation: "active",
      agent_media: "preset-deepseek",
    },
  );
  expect(migrated).toMatchObject([
    {
      provider: "openai",
      models: [
        {
          id: "backup",
          request: {
            extra_headers_custom_enable: true,
            extra_headers: { Authorization: "test" },
          },
        },
        {
          id: "active",
          request: {
            extra_headers_custom_enable: false,
            extra_headers: {},
          },
        },
      ],
    },
    {
      provider: "google",
      api_url: providers.resolve("google").urls["google-generative-ai"],
      models: [{ id: "preset-google" }],
    },
    { provider: "deepseek", models: [{ id: "preset-deepseek" }] },
  ]);
});

it("固定预设采用主用途选中的配置，并重映射全部用途到新模型 UUID", () => {
  const { providers: migrated, selection } = migrate_legacy(
    [
      { id: "preset-chatgpt", model_id: "original" },
      {
        id: "primary",
        auth_type: "oauth",
        model_id: "selected-model",
        api_url: "https://old.example",
        api_key: "discard",
      },
      { id: "secondary", auth_type: "oauth", model_id: "other" },
      {
        id: "preset-sakura",
        api_url: "http://sakura.lan:8181",
        name: "局域网翻译",
        api_key: NO_KEY_REQUIRED + "\r\nfirst\nsecond",
      },
    ],
    {
      agent: "primary",
      agent_media: "secondary",
      agent_batch_translation: "preset-chatgpt",
      translation: "preset-sakura",
    },
  );
  const chatgpt = migrated.find((p) => p.id === "chatgpt")!;
  const sakura = migrated.find((p) => p.provider === "sakura")!;
  expect(chatgpt).toMatchObject({
    id: "chatgpt",
    provider: "chatgpt",
    protocol: "openai-responses",
    api_url: "https://api.openai.com/v1",
    api_key: NO_KEY_REQUIRED,
    models: [{ model_id: "selected-model" }],
  });
  expect(sakura).toMatchObject({
    provider: "sakura",
    name: "局域网翻译",
    protocol: "openai-completions",
    api_url: "http://sakura.lan:8181",
    api_key: "first",
    models: [{ id: "preset-sakura" }],
  });
  const chatgpt_model_id = chatgpt.models[0]!.id;
  expect(chatgpt_model_id).not.toBe("chatgpt");
  expect(selection).toMatchObject({
    agent: chatgpt_model_id,
    agent_media: chatgpt_model_id,
    agent_batch_translation: chatgpt_model_id,
  });
});

it("旧版扁平配置迁移：预设去重与 siwc 转换、同连接合并命名 A + B、空名称回落且再次启动幂等", () => {
  const first = migrate_legacy(
    [
      { id: "chatgpt", provider: "chatgpt", protocol: "siwc", model_id: "gpt-old" },
      { id: "chatgpt-copy", provider: "chatgpt", protocol: "siwc", model_id: "gpt-6-luna" },
      {
        id: "user-1",
        provider: "custom",
        protocol: "openai-completions",
        name: "中转站 A",
        api_url: "https://proxy.example/v1",
        api_key: "sk-1",
        model_id: "   ",
      },
      {
        id: "user-2",
        provider: "custom",
        protocol: "openai-completions",
        name: "中转站 B",
        api_url: "https://proxy.example/v1",
        api_key: "sk-1",
        model_id: "gpt-4.1",
      },
      {
        id: "user-3",
        provider: "custom",
        protocol: "openai-completions",
        name: "",
        api_url: "https://proxy.example/v1",
        api_key: "sk-1",
        model_id: "gpt-4.1-mini",
      },
      {
        id: "u-unnamed",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "   ",
        api_url: "https://api.deepseek.com",
        api_key: "sk-ds",
        model_id: "deepseek-chat",
      },
    ],
    {
      agent: "chatgpt-copy",
      agent_batch_translation: "user-1",
      agent_media: "user-2",
    },
  );
  expect(first.providers).toHaveLength(3);
  expect(first.providers[0]).toMatchObject({
    id: "chatgpt",
    protocol: "openai-responses",
    models: [{ model_id: "gpt-6-luna" }],
  });
  expect(first.providers[1]).toMatchObject({
    name: "中转站 A + 中转站 B",
    api_url: "https://proxy.example/v1",
    api_key: "sk-1",
    models: [
      { id: "user-1", model_id: NO_MODEL_REQUIRED },
      { id: "user-2", model_id: "gpt-4.1" },
      { id: "user-3", model_id: "gpt-4.1-mini" },
    ],
  });
  // 空名称单条目回落供应商本地化名，不回落为 model_id
  expect(first.providers[2]).toMatchObject({
    provider: "deepseek",
    name: get_provider_display_name(providers.resolve("deepseek"), "zh-CN"),
    models: [{ id: "u-unnamed", model_id: "deepseek-chat" }],
  });
  expect(first.selection).toMatchObject({
    agent: first.providers[0]!.models[0]!.id,
    agent_batch_translation: "user-1",
    agent_media: "user-2",
  });

  // 已迁移配置再次启动保持完全幂等
  let count = 0;
  const second = migrate_model_settings(
    first.providers,
    undefined,
    first.selection,
    () => `again-${++count}`,
    "ZH",
    providers,
  );
  expect(second).toEqual(first);
});

it("多合一迁移支持等价端点归一、跨模板升级、同名去重与空地址隔离", () => {
  const { providers: migrated } = migrate_legacy([
    {
      id: "m1",
      provider: "custom",
      protocol: "openai-completions",
      name: "节点 A",
      api_url: "https://proxy.example/v1/",
      api_key: "sk-same",
      model_id: "model-a",
    },
    {
      id: "m2",
      provider: "openai",
      protocol: "openai-completions",
      name: "节点 B",
      api_url: "https://proxy.example/v1/chat/completions",
      api_key: "sk-same",
      model_id: "model-b",
    },
    {
      id: "m3",
      provider: "custom",
      protocol: "openai-completions",
      name: "节点 A",
      api_url: "https://proxy.example/v1",
      api_key: "sk-same",
      model_id: "model-c",
    },
    {
      id: "empty-ds",
      provider: "deepseek",
      protocol: "openai-responses",
      name: "DeepSeek",
      api_url: "",
      api_key: NO_KEY_REQUIRED,
      model_id: "deepseek-chat",
    },
    {
      id: "empty-ds-2",
      provider: "deepseek",
      protocol: "openai-responses",
      name: "DeepSeek",
      api_url: "https://api.deepseek.com",
      api_key: NO_KEY_REQUIRED,
      model_id: "deepseek-reasoner",
    },
    {
      id: "empty-oai",
      provider: "openai",
      protocol: "openai-responses",
      name: "OpenAI",
      api_url: "",
      api_key: NO_KEY_REQUIRED,
      model_id: "gpt-6-luna",
    },
  ]);

  expect(migrated).toHaveLength(3);
  expect(migrated[0]).toMatchObject({
    provider: "openai",
    name: "节点 A + 节点 B",
    api_url: "https://proxy.example/v1/",
    models: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
  });
  // 同名去重为单个 DeepSeek，且空地址按供应商默认地址与显式地址合并，但不会与 OpenAI 空地址误合
  expect(migrated[1]).toMatchObject({
    provider: "deepseek",
    name: "DeepSeek",
    api_url: "https://api.deepseek.com",
    models: [{ id: "empty-ds" }, { id: "empty-ds-2" }],
  });
  expect(migrated[2]).toMatchObject({
    provider: "openai",
    name: "OpenAI",
    models: [{ id: "empty-oai" }],
  });
});

it("同连接下 model_id 冲突时无损分槽，保留独立参数与用途选择", () => {
  const { providers: migrated, selection } = migrate_legacy(
    [
      {
        id: "trans-id",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "翻译档",
        api_url: "https://api.deepseek.com",
        api_key: "sk-1",
        model_id: "deepseek-chat",
        thinking: { level: "OFF" },
      },
      {
        id: "agent-id",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "主控档",
        api_url: "https://api.deepseek.com",
        api_key: "sk-1",
        model_id: "deepseek-chat",
        thinking: { level: "HIGH" },
      },
      {
        id: "reasoner-id",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "推理档",
        api_url: "https://api.deepseek.com",
        api_key: "sk-1",
        model_id: "deepseek-reasoner",
      },
    ],
    {
      agent: "agent-id",
      agent_batch_translation: "trans-id",
    },
  );

  expect(migrated).toHaveLength(2);
  expect(migrated[0]).toMatchObject({
    name: "翻译档 + 推理档",
    models: [
      { id: "trans-id", model_id: "deepseek-chat", thinking: { level: "OFF" } },
      { id: "reasoner-id", model_id: "deepseek-reasoner" },
    ],
  });
  expect(migrated[1]).toMatchObject({
    name: "主控档",
    models: [{ id: "agent-id", model_id: "deepseek-chat", thinking: { level: "HIGH" } }],
  });
  expect(selection).toMatchObject({
    agent: "agent-id",
    agent_batch_translation: "trans-id",
  });
});

it("旧版 translation 在缺少翻译子模型时平滑迁入统一翻译用途，本机通用端点不被误判为专用翻译模型", () => {
  const { providers: migrated, selection } = migrate_legacy(
    [
      { id: "main", api_url: "https://api.openai.com/v1", api_key: "k1" },
      { id: "local-llm", api_url: "http://127.0.0.1:8000/v1", api_key: "local-key" },
      { id: "preset-sakura", api_url: "http://sakura.lan:8181" },
    ],
    {
      agent: "main",
      translation: "preset-sakura",
    },
  );
  const sakura = migrated.find((p) => p.provider === "sakura")!;
  const local_llm = migrated.find((p) => p.models.some((m) => m.id === "local-llm"))!;
  expect(local_llm.provider).toBe("custom");
  expect(selection).toMatchObject({
    agent: "main",
    agent_batch_translation: sakura.models[0]!.id,
    agent_media: null,
  });
});

it("拆分有效密钥时保留首项，用密钥末尾命名并避开已有名称", () => {
  const result = migrate_legacy(
    [
      {
        id: "vertex",
        name: "Vertex",
        api_format: "Google",
        api_url: "https://aiplatform.googleapis.com/v1",
        api_key: NO_KEY_REQUIRED + "\r\n first \nfirst\nkey-2222\nother-2222",
      },
      { id: "local", name: "Vertex_2222", api_url: "http://localhost:9000" },
    ],
    { agent_media: "vertex" },
  );
  expect(result.providers).toMatchObject([
    { name: "Vertex", api_key: "first", models: [{ id: "vertex" }] },
    { name: "Vertex_2222_2", api_key: "key-2222" },
    { name: "Vertex_2222_3", api_key: "other-2222" },
    { name: "Vertex_2222", models: [{ id: "local" }] },
  ]);
});
