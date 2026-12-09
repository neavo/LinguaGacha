import { expect, it } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { get_provider_display_name, NO_KEY_REQUIRED, NO_MODEL_REQUIRED } from "../../domain/model";
import { providers } from "../../test/model-provider-fixture";
import { migrate_model_settings } from "./model-settings-migration";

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

it("按旧配置目的地采用目录地址或保留自定义部署地址", () => {
  for (const [id, api_format, api_url, provider, protocol] of [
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
  ] as const) {
    expect(migrate_legacy([{ id, api_format, api_url, api_key: "key" }]).providers).toMatchObject([
      { provider, protocol, api_url: providers.resolve(provider).urls[protocol], models: [{ id }] },
    ]);
  }

  for (const [id, api_format, api_url, provider, protocol] of [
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
  ] as const) {
    expect(migrate_legacy([{ id, api_format, api_url }]).providers).toMatchObject([
      { provider, protocol, api_url, models: [{ id }] },
    ]);
  }
});

it("清理未启用模板、保留启用扩展与用途选择，固定预设主用途重映射并迁入旧 translation", () => {
  const tpl = {
    api_format: "OpenAI",
    type: "CUSTOM_OPENAI",
    api_url: "https://api.openai.com/v1",
    api_key: NO_KEY_REQUIRED,
  };
  const { providers: kept } = migrate_legacy(
    [
      { ...tpl, id: "idle" },
      { ...tpl, id: "" },
      { id: "preset-siliconflow", api_url: "https://api.siliconflow.cn/v1" },
      {
        ...tpl,
        id: "backup",
        request: { extra_headers_custom_enable: true, extra_headers: { Authorization: "test" } },
      },
      { ...tpl, id: "active" },
      {
        id: "preset-google",
        api_format: "Google",
        api_url: "https://generativelanguage.googleapis.com",
      },
    ],
    { translation: "preset-google", agent_batch_translation: "active" },
  );
  expect(kept).toMatchObject([
    {
      provider: "openai",
      models: [
        {
          id: "backup",
          request: { extra_headers_custom_enable: true, extra_headers: { Authorization: "test" } },
        },
        { id: "active", request: { extra_headers_custom_enable: false, extra_headers: {} } },
      ],
    },
    { provider: "google", models: [{ id: "preset-google" }] },
  ]);

  // 固定预设采用主用途选中的配置并重映射全部用途；旧 translation 迁入 agent_batch_translation；本机端点不被误判为 sakura
  const { providers: mapped, selection } = migrate_legacy(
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
      { id: "local-llm", api_url: "http://127.0.0.1:8000/v1", api_key: "local-key" },
      {
        id: "preset-sakura",
        api_url: "http://sakura.lan:8181",
        name: "局域网翻译",
        api_key: `${NO_KEY_REQUIRED}\r\nfirst\nsecond`,
      },
    ],
    { agent: "primary", agent_media: "secondary", translation: "preset-sakura" },
  );
  const chatgpt = mapped.find((p) => p.id === "chatgpt")!;
  const sakura = mapped.find((p) => p.provider === "sakura")!;
  expect(chatgpt).toMatchObject({
    provider: "chatgpt",
    protocol: "openai-responses",
    api_url: "https://api.openai.com/v1",
    api_key: NO_KEY_REQUIRED,
    models: [{ model_id: "selected-model" }],
  });
  expect(sakura).toMatchObject({
    name: "局域网翻译",
    api_key: "first",
    models: [{ id: "preset-sakura" }],
  });
  expect(mapped.find((p) => p.models.some((m) => m.id === "local-llm"))?.provider).toBe("custom");
  expect(selection).toMatchObject({
    agent: chatgpt.models[0]!.id,
    agent_media: chatgpt.models[0]!.id,
    agent_batch_translation: sakura.models[0]!.id,
  });
});

it("多合一合并支持 siwc 转换、等价端点归一、命名拼接/回落、空地址隔离且二次迁移幂等", () => {
  const first = migrate_legacy(
    [
      { id: "chatgpt", provider: "chatgpt", protocol: "siwc", model_id: "gpt-old" },
      { id: "chatgpt-copy", provider: "chatgpt", protocol: "siwc", model_id: "gpt-6-luna" },
      {
        id: "m1",
        provider: "custom",
        protocol: "openai-completions",
        name: "节点 A",
        api_url: "https://proxy.example/v1/",
        api_key: "sk-1",
        model_id: "   ",
      },
      {
        id: "m2",
        provider: "openai",
        protocol: "openai-completions",
        name: "节点 B",
        api_url: "https://proxy.example/v1/chat/completions",
        api_key: "sk-1",
        model_id: "gpt-4.1",
      },
      {
        id: "m3",
        provider: "custom",
        protocol: "openai-completions",
        name: "节点 A",
        api_url: "https://proxy.example/v1",
        api_key: "sk-1",
        model_id: "gpt-4.1-mini",
      },
      {
        id: "ds1",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "   ",
        api_url: "",
        api_key: NO_KEY_REQUIRED,
        model_id: "deepseek-chat",
      },
      {
        id: "ds2",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "DeepSeek",
        api_url: "https://api.deepseek.com",
        api_key: NO_KEY_REQUIRED,
        model_id: "deepseek-reasoner",
      },
      {
        id: "oai",
        provider: "openai",
        protocol: "openai-responses",
        name: "OpenAI",
        api_url: "",
        api_key: NO_KEY_REQUIRED,
        model_id: "gpt-6-luna",
      },
    ],
    { agent: "chatgpt-copy", agent_batch_translation: "m1", agent_media: "m2" },
  );

  expect(first.providers).toMatchObject([
    { id: "chatgpt", protocol: "openai-responses", models: [{ model_id: "gpt-6-luna" }] },
    {
      provider: "openai",
      name: "节点 A + 节点 B",
      api_url: "https://proxy.example/v1/",
      models: [{ id: "m1", model_id: NO_MODEL_REQUIRED }, { id: "m2" }, { id: "m3" }],
    },
    {
      provider: "deepseek",
      name: "DeepSeek",
      api_url: "https://api.deepseek.com",
      models: [{ id: "ds1" }, { id: "ds2" }],
    },
    { provider: "openai", name: "OpenAI", models: [{ id: "oai" }] },
  ]);
  expect(first.selection).toMatchObject({
    agent: first.providers[0]!.models[0]!.id,
    agent_batch_translation: "m1",
    agent_media: "m2",
  });

  // 空名称单条目回落供应商本地化名
  expect(
    migrate_legacy([
      {
        id: "u",
        provider: "deepseek",
        protocol: "openai-responses",
        name: " ",
        api_url: "https://api.deepseek.com",
        api_key: "k",
        model_id: "deepseek-chat",
      },
    ]).providers[0]?.name,
  ).toBe(get_provider_display_name(providers.resolve("deepseek"), "zh-CN"));

  // 已迁移配置再次启动完全幂等
  let count = 0;
  expect(
    migrate_model_settings(
      first.providers,
      undefined,
      first.selection,
      () => `again-${++count}`,
      "ZH",
      providers,
    ),
  ).toEqual(first);
});

it("同连接 model_id 冲突无损分槽，多密钥拆分按末尾命名并避开已有名称", () => {
  const split = migrate_legacy(
    [
      {
        id: "trans",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "翻译档",
        api_url: "https://api.deepseek.com",
        api_key: "sk-1",
        model_id: "deepseek-chat",
        thinking: { level: "OFF" },
      },
      {
        id: "agent",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "主控档",
        api_url: "https://api.deepseek.com",
        api_key: "sk-1",
        model_id: "deepseek-chat",
        thinking: { level: "HIGH" },
      },
      {
        id: "reasoner",
        provider: "deepseek",
        protocol: "openai-responses",
        name: "推理档",
        api_url: "https://api.deepseek.com",
        api_key: "sk-1",
        model_id: "deepseek-reasoner",
      },
    ],
    { agent: "agent", agent_batch_translation: "trans" },
  );
  expect(split.providers).toMatchObject([
    {
      name: "翻译档 + 推理档",
      models: [{ id: "trans", thinking: { level: "OFF" } }, { id: "reasoner" }],
    },
    { name: "主控档", models: [{ id: "agent", thinking: { level: "HIGH" } }] },
  ]);
  expect(split.selection).toMatchObject({ agent: "agent", agent_batch_translation: "trans" });

  const keys = migrate_legacy(
    [
      {
        id: "vertex",
        name: "Vertex",
        api_format: "Google",
        api_url: "https://aiplatform.googleapis.com/v1",
        api_key: `${NO_KEY_REQUIRED}\r\n first \nfirst\nkey-2222\nother-2222`,
      },
      { id: "local", name: "Vertex_2222", api_url: "http://localhost:9000" },
    ],
    { agent_media: "vertex" },
  );
  expect(keys.providers).toMatchObject([
    { name: "Vertex", api_key: "first", models: [{ id: "vertex" }] },
    { name: "Vertex_2222_2", api_key: "key-2222" },
    { name: "Vertex_2222_3", api_key: "other-2222" },
    { name: "Vertex_2222", models: [{ id: "local" }] },
  ]);
});
