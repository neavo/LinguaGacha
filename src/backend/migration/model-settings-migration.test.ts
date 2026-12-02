import { NO_KEY_REQUIRED } from "../../domain/model";
import { providers } from "../../test/model-provider-fixture";
import { expect, it } from "vitest";
import { migrate_model_settings } from "./model-settings-migration";

it("迁移选中的账户、独立密钥及免密代理，刷新保留已有身份", () => {
  let seed = 0;
  const id = () => String(++seed);
  const result = migrate_model_settings(
    [
      { id: "preset-chatgpt", api_format: "OpenAIResponses", name: "Account" },
      {
        id: "idle",
        type: "CUSTOM_OPENAI",
        api_format: "OpenAI",
        api_url: "https://api.openai.com/v1",
        api_key: NO_KEY_REQUIRED,
      },
      {
        id: "vertex",
        api_format: "Google",
        api_url: "https://aiplatform.googleapis.com/v1",
        api_key: "one\r\ntwo\none",
        name: "Vertex",
      },
      {
        id: "local",
        type: "CUSTOM_OPENAI",
        api_format: "OpenAI",
        api_url: "http://localhost:9000",
        name: "Vertex_2",
      },
      { id: "search", api_format: "OpenAI", api_url: "https://api.deepseek.com/v1", api_key: "k" },
      { id: "mistral", api_format: "OpenAI", api_url: "https://api.mistral.ai/v1" },
    ],
    { agent: "preset-chatgpt", agent_media: "vertex" },
    id,
    "EN",
    providers,
  );
  expect(result.models.map((model) => model.provider)).toEqual([
    "chatgpt",
    "google-vertex",
    "google-vertex",
    "custom",
    "deepseek",
    "mistral",
  ]);
  expect(result.models[0]).toMatchObject({ provider: "chatgpt", protocol: "siwc" });
  expect(result.models.slice(1, 3)).toMatchObject([
    { id: "vertex", api_key: "one" },
    { name: "Vertex_3", api_key: "two" },
  ]);
  expect(result.models.at(-1)).toMatchObject({
    api_url: "https://api.mistral.ai",
    protocol: "mistral-conversations",
  });
  expect(result.selection).toMatchObject({ agent: "chatgpt", agent_media: "vertex" });
  expect(migrate_model_settings(result.models, result.selection, id, "EN", providers)).toEqual(
    result,
  );
});

it.each([
  ["/v1/responses", "mistral", "mistral-conversations", "https://api.mistral.ai"],
  [
    "/proxy/v1/responses",
    "custom",
    "openai-responses",
    "https://api.mistral.ai/proxy/v1/responses",
  ],
])("按旧 Responses 端点 %s 迁移供应商、协议和地址", (path, provider, protocol, api_url) => {
  const record = {
    id: "active",
    api_format: "OpenAIResponses",
    api_url: "https://api.mistral.ai" + path,
  };
  const result = migrate_model_settings(
    [record],
    { translation: record.id },
    () => "new",
    "EN",
    providers,
  );
  expect(result.models).toMatchObject([{ id: record.id, provider, protocol, api_url }]);
});

it("保留被子用途选中的无密钥旧模板", () => {
  const previous = {
    id: "active",
    type: "CUSTOM_OPENAI",
    api_format: "OpenAI",
    api_url: "https://api.openai.com/v1",
  };
  const result = migrate_model_settings(
    [previous],
    { agent_batch_translation: "active" },
    () => "new",
    "EN",
    providers,
  );
  expect(result.models).toMatchObject([{ id: "active", provider: "custom" }]);
});

it.each([
  [NO_KEY_REQUIRED, NO_KEY_REQUIRED],
  [NO_KEY_REQUIRED + "\r\nfirst\nfirst\nsecond", "first"],
])("升级 Sakura 预设时保留部署和用途，仅使用首个有效密钥", (old_key, key) => {
  const settings = {
    name: "局域网翻译",
    api_url: "http://sakura.lan:8181",
    model_id: "sakura-local",
    threshold: { input_token_limit: 256 },
  };
  const previous = { ...settings, id: "preset-sakura", api_format: "SakuraLLM", api_key: old_key };
  const result = migrate_model_settings(
    [previous],
    { translation: previous.id },
    () => "new",
    "ZH",
    providers,
  );
  expect(result.models).toMatchObject([
    { ...settings, id: "sakura", provider: "sakura", protocol: "sakura", api_key: key },
  ]);
  expect(result.selection.translation).toBe("sakura");
});
