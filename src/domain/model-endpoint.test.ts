import { describe, expect, it } from "vitest";

import {
  build_model_request_url,
  is_default_provider_api_url,
  resolve_model_base_url,
  resolve_model_endpoint,
} from "./model-endpoint";

describe("模型接口地址", () => {
  it.each([
    ["openai-responses", "   ", "https://api.deepseek.com", true],
    [
      "anthropic-messages",
      "https://api.example/anthropic/v1/messages",
      "https://api.example/anthropic/v1/",
      true,
    ],
    ["google-vertex", "https://vertex.example/invalid", "https://vertex.example/v1", false],
    ["openai-completions", "https://api.openai.com/v1", undefined, false],
    ["openai-completions", "https://api.openai.com/v1", " ", false],
  ] as const)(
    "%s 下的地址 %s 是否跟随供应商默认值 %s：%s",
    (protocol, api_url, default_url, expected) => {
      expect(is_default_provider_api_url(api_url, protocol, default_url)).toBe(expected);
    },
  );

  it.each([
    ["https://vertex.example", "gemini-test", "https://vertex.example/v1", "gemini-test"],
    [
      "https://aiplatform.googleapis.com/v1beta1/publishers/google/",
      "models/gemini-test",
      "https://aiplatform.googleapis.com/v1beta1",
      "gemini-test",
    ],
    [
      "https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/publishers/google",
      "gemini-test",
      "https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1",
      "gemini-test",
    ],
    [
      "https://europe-west4-aiplatform.googleapis.com/projects/demo/locations/europe-west4",
      "publishers/google/models/gemini-test",
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/demo/locations/europe-west4",
      "gemini-test",
    ],
    [
      "https://aiplatform.googleapis.com/v1",
      "projects/demo/locations/global/publishers/google/models/gemini-test",
      "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
      "gemini-test",
    ],
  ])("Vertex 连接与预览共用资源规则：%s", (url, model, base_url, model_id) => {
    const endpoint = resolve_model_endpoint(url, "google-vertex", model);
    expect(endpoint).toEqual({ base_url, model_id, error: null });
    expect(build_model_request_url(url, "google-vertex", model)).toBe(
      `${base_url}/publishers/google/models/${model_id}:streamGenerateContent?alt=sse`,
    );
  });

  it.each([
    ["https://aiplatform.googleapis.com/v1beta1/projects/demo", "gemini-test", "vertex_path"],
    ["https://aiplatform.googleapis.com/v1/publishers/other", "gemini-test", "vertex_path"],
    ["https://aiplatform.googleapis.com/v1?key=secret", "gemini-test", "vertex_path"],
    [
      "https://aiplatform.googleapis.com/v1",
      "projects/demo/locations/global/models/gemini-test",
      "vertex_model",
    ],
    [
      "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
      "projects/other/locations/global/publishers/google/models/gemini-test",
      "vertex_scope",
    ],
    [
      "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
      "projects/demo/locations/us-central1/publishers/google/models/gemini-test",
      "vertex_scope",
    ],
  ])("Vertex 配置错误可定位：%s", (url, model, error) => {
    expect(resolve_model_endpoint(url, "google-vertex", model).error).toBe(error);
  });

  it("Mistral 原生协议使用代理根地址，OpenAI 协议保留版本路径", () => {
    const url = "https://proxy.example/v1";
    expect(resolve_model_base_url(url, "mistral-conversations")).toBe("https://proxy.example");
    expect(resolve_model_base_url(url, "openai-completions")).toBe(url);
  });

  it.each(["gemini-test", "models/gemini-test", "tunedModels/custom-test", "vendor/custom-model"])(
    "Developer 与第三方 Google 的 SDK 模型身份保留输入：%s",
    (model_id) => {
      expect(
        resolve_model_endpoint("https://proxy.example/v1beta", "google-generative-ai", model_id)
          .model_id,
      ).toBe(model_id);
    },
  );
  it.each([
    ["openai-completions", "", "https://api.openai.com/v1"],
    ["openai-completions", " https://api.example/v1/responses/ ", "https://api.example/v1"],
    [
      "anthropic-messages",
      "https://proxy.example/anthropic/v1/",
      "https://proxy.example/anthropic",
    ],
    ["anthropic-messages", "https://proxy.example/v1/messages", "https://proxy.example"],
    ["google-generative-ai", "https://proxy.example/v1alpha", "https://proxy.example/v1alpha"],
  ] as const)("%s 按 SDK 契约归一请求根地址 %s", (protocol, api_url, expected) => {
    expect(resolve_model_base_url(api_url, protocol)).toBe(expected);
  });

  it.each([
    ["openai-completions", "https://proxy.example/v1/chat/completions", "/v1/chat/completions"],
    ["openai-responses", "https://proxy.example/v1/chat/completions", "/v1/responses"],
    ["sakura", "https://proxy.example/v1", "/v1/chat/completions"],
    ["anthropic-messages", "https://proxy.example/v1", "/v1/messages"],
    [
      "google-generative-ai",
      "https://proxy.example",
      "/v1beta/models/test-model:streamGenerateContent?alt=sse",
    ],
  ] as const)("%s 预览生成端点", (protocol, api_url, path) => {
    expect(build_model_request_url(api_url, protocol, "test-model")).toBe(
      `https://proxy.example${path}`,
    );
  });

  it.each(["models/gemini-test", "tunedModels/custom-test"])(
    "Google 保留 SDK 识别的模型前缀 %s",
    (model_id) => {
      expect(
        build_model_request_url("https://proxy.example", "google-generative-ai", model_id),
      ).toBe(`https://proxy.example/v1beta/${model_id}:streamGenerateContent?alt=sse`);
    },
  );
});
