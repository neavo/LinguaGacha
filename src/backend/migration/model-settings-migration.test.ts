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
        api_key: "no_key_required",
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
  );
  expect(result.models.map((model) => model.provider)).toEqual([
    "chatgpt",
    "google-vertex",
    "google-vertex",
    "custom",
    "deepseek",
    "mistral",
  ]);
  expect(result.models.slice(1, 3)).toMatchObject([
    { id: "vertex", api_key: "one" },
    { name: "Vertex_3", api_key: "two" },
  ]);
  expect(result.models.at(-1)).toMatchObject({
    api_url: "https://api.mistral.ai",
    protocol: "mistral-conversations",
  });
  expect(result.selection).toMatchObject({ agent: "chatgpt", agent_media: "vertex" });
  expect(migrate_model_settings(result.models, result.selection, id, "EN")).toEqual(result);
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
  );
  expect(result.models).toMatchObject([{ id: "active", provider: "custom" }]);
});
