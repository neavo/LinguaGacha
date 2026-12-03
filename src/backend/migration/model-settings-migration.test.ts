import { expect, it } from "vitest";
import type { JsonRecord } from "../../domain/json";
import { get_provider_display_name, NO_KEY_REQUIRED } from "../../domain/model";
import { providers } from "../../test/model-provider-fixture";
import { migrate_model_settings } from "./model-settings-migration";

/** 为拆出的密钥副本分配可复现的 ID。 */
function migrate(records: JsonRecord[], selection: JsonRecord = {}) {
  let count = 0;
  return migrate_model_settings(records, selection, () => `new-${++count}`, "ZH", providers);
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
    const { models } = migrate([{ id, api_format, api_url, api_key: "key" }]);
    expect(models).toMatchObject([
      { provider, protocol, api_url: providers.resolve(provider).urls[protocol] },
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
  const { models } = migrate([{ id, api_format, api_url }]);
  expect(models).toMatchObject([{ provider, protocol, api_url }]);
});

it("清理未启用模板，保留用途选择与启用了请求扩展的备用模型", () => {
  const template = {
    api_format: "OpenAI",
    type: "CUSTOM_OPENAI",
    api_url: "https://api.openai.com/v1",
    api_key: NO_KEY_REQUIRED,
  };
  const request = { extra_headers_custom_enable: true, extra_headers: { Authorization: "test" } };
  const { models } = migrate(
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
  expect(models).toMatchObject([
    { id: "backup", provider: "openai", request },
    { id: "active", provider: "custom", api_url: template.api_url },
    {
      id: "preset-google",
      provider: "google",
      api_url: providers.resolve("google").urls["google-generative-ai"],
    },
    { id: "preset-deepseek", provider: "deepseek" },
  ]);
});

it("固定预设采用主用途选中的配置，并重映射所有用途", () => {
  const { models, selection } = migrate(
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
  expect(models).toMatchObject([
    {
      id: "chatgpt",
      provider: "chatgpt",
      protocol: "siwc",
      model_id: "selected-model",
      api_url: providers.resolve("chatgpt").urls.siwc,
      api_key: "",
    },
    {
      id: "sakura",
      provider: "sakura",
      name: get_provider_display_name(providers.resolve("sakura"), "zh-CN"),
      protocol: "openai-completions",
      api_url: "http://sakura.lan:8181",
      api_key: "first",
    },
  ]);
  expect(selection).toEqual({
    agent: "chatgpt",
    agent_search: "deepseek",
    agent_media: "chatgpt",
    agent_batch_translation: "chatgpt",
  });
});

it("旧版 translation 在缺少翻译子模型时平滑迁入统一翻译用途", () => {
  const { selection } = migrate(
    [
      { id: "main", api_url: "https://api.openai.com/v1", api_key: "k1" },
      { id: "preset-sakura", api_url: "http://sakura.lan:8181" },
    ],
    {
      agent: "main",
      translation: "preset-sakura",
    },
  );
  expect(selection).toEqual({
    agent: "main",
    agent_batch_translation: "sakura",
    agent_search: "deepseek",
    agent_media: null,
  });
});

it("拆分有效密钥时保留首项，用密钥末尾命名并避开已有名称，再次迁移结果一致", () => {
  const result = migrate(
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
  expect(result.models).toMatchObject([
    { id: "vertex", name: "Vertex", api_key: "first" },
    { id: "new-1", name: "Vertex_2222_2", api_key: "key-2222" },
    { id: "new-2", name: "Vertex_2222_3", api_key: "other-2222" },
    { id: "local", name: "Vertex_2222" },
  ]);
  expect(migrate(result.models, result.selection)).toEqual(result);
});
