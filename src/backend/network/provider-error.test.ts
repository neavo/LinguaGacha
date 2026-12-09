import { describe, expect, it } from "vitest";
import { create_provider_error, read_provider_response_error } from "./provider-error";

describe("模型接口原始错误", () => {
  it("提取各类错误结构与内部机器码、避免泄露敏感字段，并支持纯文本与状态码回退", async () => {
    for (const [body, message, provider_code] of [
      [
        { error: "invalid_grant", error_description: "Session expired.", access_token: "secret" },
        "Session expired.",
        "invalid_grant",
      ],
      [
        { error: { code: "rate_limit_exceeded", message: "Try later." } },
        "Try later.",
        "rate_limit_exceeded",
      ],
      [
        { detail: { error: { code: "not_available", message: "Unavailable" } } },
        "Unavailable",
        "not_available",
      ],
      [{ detail: "Workspace cannot use model." }, "Workspace cannot use model.", undefined],
    ] as const) {
      const err = create_provider_error(body, 403);
      expect(err).toMatchObject({
        code: "model.provider_failed",
        message,
        public_details: { status: 403 },
        diagnostic_context: { status: 403, provider_code },
      });
      expect(JSON.stringify(err)).not.toContain("secret");
    }
    expect(
      (await read_provider_response_error(new Response("Upstream error", { status: 503 }))).message,
    ).toBe("Upstream error");
    expect(create_provider_error({}, 502).message).toBe("HTTP 502");
  });
});
