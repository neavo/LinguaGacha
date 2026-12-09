import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { register_post_json_route } from "./api-request";

describe("register_post_json_route", () => {
  it("解析对象 JSON 返回成功壳，非法 JSON 与非对象请求交统一错误出口", async () => {
    const app = new Hono();
    const handler = vi.fn((body: Record<string, unknown>) => ({ echoed: body["value"] ?? null }));
    const on_error = vi.fn((_error: unknown, _path: string, request_id: string) =>
      Response.json({ request_id }, { status: 400 }),
    );
    register_post_json_route(app, "/api/test", handler, on_error);

    const post = (body: string) =>
      app.request("/api/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });

    await expect((await post(JSON.stringify({ value: 7 }))).json()).resolves.toEqual({
      ok: true,
      data: { echoed: 7 },
    });

    for (const invalid of [null, [], "text", 1, true]) {
      const res = await post(JSON.stringify(invalid));
      expect(res.status).toBe(400);
      expect(on_error).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: "request.validation_failed" }),
        "/api/test",
        expect.any(String),
      );
    }
    expect(handler).toHaveBeenCalledTimes(1);

    const bad_json = await post("{");
    const body = (await bad_json.json()) as { request_id?: string };
    expect(bad_json.status).toBe(400);
    expect(on_error).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: "request.invalid_json" }),
      "/api/test",
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/u);
  });
});
