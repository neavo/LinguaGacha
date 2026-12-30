import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentImageHost } from "../../shared/agent-image";
import type {
  BackendRuntimeHostOperation,
  BackendRuntimeMainMessage,
  BackendRuntimeWorkerMessage,
} from "../../shared/backend-runtime";
import type { ImageTextHost } from "../../shared/image-text";
import { run_backend_runtime, type BackendRuntimePort } from "./backend-runtime";

const RESOURCES = {
  builtinRoot: "E:/app.asar/builtin",
  fontsDirectory: "E:/app/fonts",
  binDirectory: "E:/app/bin",
  backendParsersDirectory: "E:/app/backend-parsers",
  agentNpmCliDirectory: "E:/app/agent-npm-cli",
  agentRuntimeDirectory: "E:/app/agent-runtime",
} as const;

const runtime_mocks = vi.hoisted(() => {
  const start = vi.fn();
  const stop = vi.fn(async () => undefined);
  const constructor_options: unknown[] = [];
  const log_manager = { warning: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  class GuiBackendBootstrap {
    constructor(options: unknown) {
      constructor_options.push(options);
    }
    start = start;
    stop = stop;
  }
  return { GuiBackendBootstrap, constructor_options, log_manager, start, stop };
});

vi.mock("./gui-backend-bootstrap", () => ({
  GuiBackendBootstrap: runtime_mocks.GuiBackendBootstrap,
}));
vi.mock("../worker/worker-execution", () => ({
  resolve_desktop_bundle_dir_from_module_url: () => "E:/app/dist-electron",
  build_worker_threads_backend_worker_execution_from_desktop_bundle_dir: () => ({
    kind: "worker_threads",
  }),
}));
vi.mock("../log/log-text", () => ({ t_main_log: (key: string) => `translated:${key}` }));

function create_port() {
  let listener: ((message: BackendRuntimeMainMessage) => void) | null = null;
  const messages: BackendRuntimeWorkerMessage[] = [];
  return {
    messages,
    postMessage: (message: BackendRuntimeWorkerMessage) => messages.push(message),
    on: (_event: "message", fn: (message: BackendRuntimeMainMessage) => void) => {
      listener = fn;
    },
    emit: (message: BackendRuntimeMainMessage) => listener?.(message),
    close: vi.fn(),
  } satisfies BackendRuntimePort & {
    messages: BackendRuntimeWorkerMessage[];
    emit: (message: BackendRuntimeMainMessage) => void;
  };
}

function get_host_request(
  port: { messages: BackendRuntimeWorkerMessage[] },
  kind: BackendRuntimeHostOperation["kind"],
) {
  const request = port.messages.findLast(
    (msg): msg is Extract<BackendRuntimeWorkerMessage, { type: "host_request" }> =>
      msg.type === "host_request" && msg.operation.kind === kind,
  );
  if (!request) throw new Error(`缺少 ${kind} 宿主请求。`);
  return request;
}

describe("run_backend_runtime", () => {
  beforeEach(() => {
    runtime_mocks.constructor_options.length = 0;
    runtime_mocks.start.mockReset();
    runtime_mocks.stop.mockClear();
    runtime_mocks.log_manager.error.mockClear();
    runtime_mocks.start.mockResolvedValue({
      apiBaseUrl: "http://127.0.0.1:4567",
      readAppLanguage: () => "EN",
      backendServices: {
        app: {
          metadata: { read_version: () => "1.2.3" },
          paths: { get_berserker_update_root_dir: () => "E:/userdata/berserker" },
        },
        logManager: runtime_mocks.log_manager,
      },
    });
  });

  it("发布 ready、路由宿主能力与控制消息，关闭时拒绝未决请求并停机", async () => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      resources: RESOURCES,
      moduleUrl: "file:///E:/app/dist-electron/backend-runtime-worker-entry.js",
      port,
    });

    expect(port.messages[0]).toEqual({
      type: "ready",
      data: {
        apiBaseUrl: "http://127.0.0.1:4567",
        berserkerUpdateRootDir: "E:/userdata/berserker",
        appVersion: "1.2.3",
      },
    });
    const opts = runtime_mocks.constructor_options[0] as {
      proxyResolver: { resolveProxy: (url: string, signal?: AbortSignal) => Promise<string> };
      openDirectory: (path: string) => Promise<void>;
      pickSavePath: (name: string) => Promise<string | null>;
    };

    // 代理成功与失败透传
    const proxy = opts.proxyResolver.resolveProxy("https://example.com");
    const proxy_req = get_host_request(port, "resolve_proxy");
    port.emit({
      type: "host_response",
      requestId: proxy_req.requestId,
      result: { ok: true, data: "PROXY 127.0.0.1:7890" },
    });
    await expect(proxy).resolves.toBe("PROXY 127.0.0.1:7890");

    const open = opts.openDirectory("E:/output");
    const open_req = get_host_request(port, "open_directory");
    port.emit({
      type: "host_response",
      requestId: open_req.requestId,
      result: { ok: false, error: { message: "无法打开目录" } },
    });
    await expect(open).rejects.toThrow("无法打开目录");

    // 可立即取消的宿主请求结算原始原因并忽略迟到回包
    const ac = new AbortController();
    const abort_reason = new Error("abort proxy");
    const cancelled_proxy = opts.proxyResolver.resolveProxy("https://example.com", ac.signal);
    const cancelled_req = get_host_request(port, "resolve_proxy");
    const cancelled_check = expect(cancelled_proxy).rejects.toBe(abort_reason);
    ac.abort(abort_reason);
    await cancelled_check;
    expect(() =>
      port.emit({
        type: "host_response",
        requestId: cancelled_req.requestId,
        result: { ok: true, data: null },
      }),
    ).not.toThrow();

    // 控制请求与关闭时拒绝未决保存请求
    const pending_save = opts.pickSavePath("report.md");
    const save_rejected = expect(pending_save).rejects.toThrow("Backend runtime is closed.");
    port.emit({ type: "read_app_language", requestId: "lang-1" });
    port.emit({
      type: "record_host_diagnostic",
      requestId: "diag-1",
      level: "error",
      messageKey: "app.diagnostic.renderer.process_exited",
      context: { window_kind: "main" },
    });
    port.emit({ type: "stop", requestId: "stop-1" });
    await save_rejected;
    await vi.waitFor(() => expect(port.close).toHaveBeenCalledOnce());

    expect(port.messages).toContainEqual({
      type: "response",
      requestId: "lang-1",
      result: { ok: true, data: "EN" },
    });
    expect(runtime_mocks.log_manager.error).toHaveBeenCalledWith(
      "translated:app.diagnostic.renderer.process_exited",
      { source: "electron-main", context: { window_kind: "main" } },
    );
    expect(runtime_mocks.stop).toHaveBeenCalledOnce();
  });

  it("图片与文本页宿主取消后等待窗口清理回包，并保留原始取消原因", async () => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      resources: RESOURCES,
      moduleUrl: import.meta.url,
      port,
    });
    const { imageTextHost, imageHost } = runtime_mocks.constructor_options[0] as {
      imageTextHost: ImageTextHost;
      imageHost: AgentImageHost;
    };

    const text_ac = new AbortController();
    const text_reason = new Error("cancel text");
    let text_settled = false;
    const text_pending = imageTextHost(
      { kind: "render_image_text", pages: [] },
      text_ac.signal,
    ).finally(() => {
      text_settled = true;
    });
    const text_rejected = expect(text_pending).rejects.toBe(text_reason);
    const text_req = get_host_request(port, "render_image_text");
    text_ac.abort(text_reason);
    await Promise.resolve();
    expect(text_settled).toBe(false);
    expect(port.messages).toContainEqual({ type: "host_cancel", requestId: text_req.requestId });
    port.emit({
      type: "host_response",
      requestId: text_req.requestId,
      result: { ok: true, data: { sheets: [], pages: [] } },
    });
    await text_rejected;

    // 字体查询共用绘字隐藏窗口，取消同样等待宿主清理回包。
    const fonts_ac = new AbortController();
    const fonts_reason = new Error("cancel fonts");
    let fonts_settled = false;
    const fonts_pending = imageTextHost({ kind: "list_image_text_fonts" }, fonts_ac.signal).finally(
      () => {
        fonts_settled = true;
      },
    );
    const fonts_rejected = expect(fonts_pending).rejects.toBe(fonts_reason);
    const fonts_req = get_host_request(port, "list_image_text_fonts");
    fonts_ac.abort(fonts_reason);
    await Promise.resolve();
    expect(fonts_settled).toBe(false);
    expect(port.messages).toContainEqual({ type: "host_cancel", requestId: fonts_req.requestId });
    port.emit({
      type: "host_response",
      requestId: fonts_req.requestId,
      result: { ok: true, data: [] },
    });
    await fonts_rejected;

    const img_ac = new AbortController();
    const img_reason = new Error("cancel image");
    const img_pending = imageHost(
      {
        kind: "prepare_image",
        bytes: new Uint8Array([1]),
        mimeType: "image/png",
        outputMimeType: "image/webp",
      },
      img_ac.signal,
    );
    const img_rejected = expect(img_pending).rejects.toBe(img_reason);
    const img_req = get_host_request(port, "prepare_image");
    img_ac.abort(img_reason);
    expect(port.messages).toContainEqual({ type: "host_cancel", requestId: img_req.requestId });
    port.emit({
      type: "host_response",
      requestId: img_req.requestId,
      result: { ok: false, error: { name: "Error", message: "Window closed" } },
    });
    await img_rejected;
  });

  it("启动失败时发送结构化错误、释放资源并关闭端口", async () => {
    runtime_mocks.start.mockRejectedValueOnce(new Error("端口占用"));
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      resources: RESOURCES,
      moduleUrl: import.meta.url,
      port,
    });
    expect(port.messages).toContainEqual({
      type: "start_failed",
      error: expect.objectContaining({ message: "端口占用" }),
    });
    expect(runtime_mocks.stop).toHaveBeenCalledOnce();
    expect(port.close).toHaveBeenCalledOnce();
  });
});
