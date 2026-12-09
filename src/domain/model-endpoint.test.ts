import { describe, expect, it } from "vitest";
import {
  build_model_request_url,
  is_default_provider_api_url,
  resolve_model_base_url,
  resolve_model_endpoint,
} from "./model-endpoint";

describe("模型接口地址", () => {
  it("各协议归一请求根地址、预览端点并判断供应商默认地址", () => {
    expect(
      is_default_provider_api_url(
        "https://api.example/anthropic/v1/messages",
        "anthropic-messages",
        "https://api.example/anthropic/v1/",
      ),
    ).toBe(true);
    expect(is_default_provider_api_url("   ", "openai-responses", "https://api.deepseek.com")).toBe(
      false,
    );
    expect(
      is_default_provider_api_url(
        "https://vertex.example/invalid",
        "google-vertex",
        "https://vertex.example/v1",
      ),
    ).toBe(false);

    for (const [protocol, api_url, expected_base] of [
      ["openai-completions", "", "https://api.openai.com/v1"],
      ["openai-completions", " https://api.example/v1/responses/ ", "https://api.example/v1"],
      [
        "anthropic-messages",
        "https://proxy.example/anthropic/v1/",
        "https://proxy.example/anthropic",
      ],
      ["anthropic-messages", "https://proxy.example/v1/messages", "https://proxy.example"],
      ["mistral-conversations", "https://proxy.example/v1", "https://proxy.example"],
      ["google-generative-ai", "https://proxy.example/v1alpha", "https://proxy.example/v1alpha"],
    ] as const) {
      expect(resolve_model_base_url(api_url, protocol)).toBe(expected_base);
    }

    for (const [protocol, api_url, model, path] of [
      [
        "openai-completions",
        "https://proxy.example/v1/chat/completions",
        "test",
        "/v1/chat/completions",
      ],
      ["openai-responses", "https://proxy.example/v1/chat/completions", "test", "/v1/responses"],
      ["anthropic-messages", "https://proxy.example/v1", "test", "/v1/messages"],
      [
        "google-generative-ai",
        "https://proxy.example",
        "test",
        "/v1beta/models/test:streamGenerateContent?alt=sse",
      ],
      [
        "google-generative-ai",
        "https://proxy.example",
        "tunedModels/custom",
        "/v1beta/tunedModels/custom:streamGenerateContent?alt=sse",
      ],
    ] as const) {
      expect(build_model_request_url(api_url, protocol, model)).toBe(
        `https://proxy.example${path}`,
      );
    }
  });

  it("Vertex 解析项目/区域/版本并定位非法路径、模型与作用域冲突", () => {
    for (const [url, model, base_url, model_id] of [
      ["https://vertex.example", "gemini-test", "https://vertex.example/v1", "gemini-test"],
      [
        "https://aiplatform.googleapis.com/v1beta1/publishers/google/",
        "models/gemini-test",
        "https://aiplatform.googleapis.com/v1beta1",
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
    ] as const) {
      expect(resolve_model_endpoint(url, "google-vertex", model)).toEqual({
        base_url,
        model_id,
        error: null,
      });
      expect(build_model_request_url(url, "google-vertex", model)).toBe(
        `${base_url}/publishers/google/models/${model_id}:streamGenerateContent?alt=sse`,
      );
    }

    for (const [url, model, error] of [
      ["https://aiplatform.googleapis.com/v1beta1/projects/demo", "gemini-test", "vertex_path"],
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
    ] as const) {
      expect(resolve_model_endpoint(url, "google-vertex", model).error).toBe(error);
    }
  });
});
