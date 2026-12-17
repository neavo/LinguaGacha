import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

class EventSourceStub {
  constructor(public readonly url: string) {}
}

describe("desktop-api", () => {
  beforeEach(() => {
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      writable: true,
      value: create_desktop_bridge_api_mock({
        backendApi: { baseUrl: "http://127.0.0.1:38191/" },
      }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("api_get / api_fetch 解包 envelope 并保留后端错误 code 与 details", async () => {
    const fetch_mock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: true, data: { state: "idle" } }))
      .mockResolvedValueOnce(
        Response.json(
          {
            ok: false,
            error: {
              code: "data.revision_conflict",
              message: "The file changed on disk.",
              details: { section: "items" },
            },
          },
          { status: 409 },
        ),
      );
    vi.stubGlobal("fetch", fetch_mock);

    const { DesktopApiError, api_get, api_fetch, is_project_missing_error } =
      await import("./desktop-api");
    expect(is_project_missing_error(new DesktopApiError({ code: "project.not_found" }))).toBe(true);
    expect(is_project_missing_error(new DesktopApiError({ code: "project.not_loaded" }))).toBe(
      true,
    );
    expect(is_project_missing_error(new DesktopApiError({ code: "data.revision_conflict" }))).toBe(
      false,
    );
    expect(is_project_missing_error(new Error("plain"))).toBe(false);
    await expect(api_get("/api/agent/snapshot")).resolves.toEqual({ state: "idle" });
    expect(fetch_mock).toHaveBeenCalledWith("http://127.0.0.1:38191/api/agent/snapshot", {
      method: "GET",
    });

    const failure = api_fetch("/api/workbench/files/import", {});
    await expect(failure).rejects.toBeInstanceOf(DesktopApiError);
    await expect(failure).rejects.toMatchObject({
      code: "data.revision_conflict",
      details: { section: "items" },
      message: "The file changed on disk.",
    });
  });

  it("api_upload / api_blob 保持二进制体、透传取消信号并复用错误壳", async () => {
    const fetch_mock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: true, data: { uploadId: "id" } }))
      .mockResolvedValueOnce(new Response(Uint8Array.of(0, 255)))
      .mockResolvedValueOnce(
        Response.json({ ok: false, error: { code: "file.not_found" } }, { status: 404 }),
      );
    vi.stubGlobal("fetch", fetch_mock);

    const { api_upload, api_blob } = await import("./desktop-api");
    const controller = new AbortController();
    const file = new Blob(["file"]);

    await expect(
      api_upload("/api/agent/uploads?name=test", file, controller.signal),
    ).resolves.toEqual({ uploadId: "id" });
    expect(fetch_mock).toHaveBeenCalledWith(
      "http://127.0.0.1:38191/api/agent/uploads?name=test",
      expect.objectContaining({ body: file, signal: controller.signal }),
    );
    const blob = await api_blob("/api/agent/uploads/id", controller.signal);
    expect(Buffer.from(await blob.arrayBuffer()).equals(Uint8Array.of(0, 255))).toBe(true);
    await expect(api_blob("/api/agent/uploads/missing", controller.signal)).rejects.toMatchObject({
      code: "file.not_found",
    });
  });

  it("open_event_stream 通过统一 SSE 路径连接 Backend 事件流", async () => {
    vi.stubGlobal("EventSource", EventSourceStub);
    const { open_event_stream } = await import("./desktop-api");
    const source = open_event_stream() as unknown as EventSourceStub;
    expect(source).toBeInstanceOf(EventSourceStub);
    expect(source.url).toBe("http://127.0.0.1:38191/api/events/stream");
  });
});
