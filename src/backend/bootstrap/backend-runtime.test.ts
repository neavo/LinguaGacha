import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentImageHost } from "../../shared/agent-image";
import type { ImageTextHost } from "../../shared/image-text";

import type {
  BackendRuntimeHostOperation,
  BackendRuntimeMainMessage,
  BackendRuntimeWorkerMessage,
} from "../../shared/backend-runtime";
import { run_backend_runtime, type BackendRuntimePort } from "./backend-runtime";

const RUNTIME_DIRECTORY = "E:/runtime";

const runtime_mocks = vi.hoisted(() => {
  const start = vi.fn();
  const stop = vi.fn(async () => undefined);
  const constructor_options: unknown[] = [];
  const log_manager = {
    warning: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
  /** 由测试决定启动和关闭结果，验证 worker 协议的生命周期。 */
  class GuiBackendBootstrap {
    /** 捕获组合根依赖，允许测试直接触发宿主回调。 */
    constructor(options: unknown) {
      constructor_options.push(options);
    }

    start = start;
    stop = stop;
  }
  return {
    GuiBackendBootstrap,
    constructor_options,
    log_manager,
    start,
    stop,
  };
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

describe("run_backend_runtime", () => {
  it("文本页宿主取消后继续等待窗口关闭回包", async () => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app/builtin",
      moduleUrl: import.meta.url,
      workspaceRuntimeDirectory: RUNTIME_DIRECTORY,
      fontsDirectory: "E:/app/fonts",
      port,
    });
    const { imageTextHost } = runtime_mocks.constructor_options[0] as {
      imageTextHost: ImageTextHost;
    };
    const controller = new AbortController();
    const reason = new Error("cancel text page");
    let settled = false;
    const pending = imageTextHost(
      {
        kind: "render_image_text_page",
        page: [],
      },
      controller.signal,
    ).finally(() => {
      settled = true;
    });
    const rejected = expect(pending).rejects.toBe(reason);
    const request = get_host_request(port, "render_image_text_page");
    controller.abort(reason);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(port.messages).toContainEqual({ type: "host_cancel", requestId: request.requestId });
    port.emit({
      type: "host_response",
      requestId: request.requestId,
      result: { ok: true, data: [] },
    });
    await rejected;
  });
  it.each([true, false])("图片宿主取消等待清理回包，回包成功=%s 时保留取消原因", async (ok) => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app/builtin",
      moduleUrl: import.meta.url,
      workspaceRuntimeDirectory: RUNTIME_DIRECTORY,
      fontsDirectory: "E:/app/fonts",
      port,
    });
    const { imageHost } = runtime_mocks.constructor_options[0] as { imageHost: AgentImageHost };
    const controller = new AbortController();
    const reason = new Error("cancel image");
    const pending = imageHost(
      {
        kind: "prepare_image",
        bytes: new Uint8Array([1]),
        mimeType: "image/png",
        policy: { maxEdge: 1920, maxPixels: 32_000_000, maxBytes: 1024, quality: 0.85 },
      },
      controller.signal,
    );
    const rejected = expect(pending).rejects.toBe(reason);
    const request = get_host_request(port, "prepare_image");
    controller.abort(reason);
    expect(port.messages).toContainEqual({ type: "host_cancel", requestId: request.requestId });
    port.emit({
      type: "host_response",
      requestId: request.requestId,
      result: ok
        ? {
            ok: true,
            data: {
              bytes: new Uint8Array([1]),
              width: 1,
              height: 1,
              originalWidth: 1,
              originalHeight: 1,
            },
          }
        : { ok: false, error: { name: "Error", message: "Window closed" } },
    });
    await rejected;
  });
  beforeEach(() => {
    runtime_mocks.constructor_options.length = 0;
    runtime_mocks.start.mockReset();
    runtime_mocks.stop.mockClear();
    runtime_mocks.log_manager.warning.mockClear();
    runtime_mocks.log_manager.error.mockClear();
    runtime_mocks.log_manager.fatal.mockClear();
    runtime_mocks.start.mockResolvedValue({
      apiBaseUrl: "http://127.0.0.1:4567",
      readAppLanguage: () => "EN",
      backendServices: {
        app: {
          metadata: { read_version: () => "1.2.3" },
          paths: {
            get_berserker_update_root_dir: () => "E:/userdata/berserker",
            get_aria2_cache_dir: () => "E:/userdata/cache/aria2",
          },
        },
        logManager: runtime_mocks.log_manager,
      },
    });
  });

  it("发布 ready，并通过结构化消息处理宿主能力与控制请求", async () => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app.asar/builtin",
      moduleUrl: "file:///E:/app/dist-electron/backend-runtime-worker-entry.js",
      workspaceRuntimeDirectory: RUNTIME_DIRECTORY,
      fontsDirectory: "E:/app/fonts",
      port,
    });

    expect(port.messages[0]).toEqual({
      type: "ready",
      data: {
        apiBaseUrl: "http://127.0.0.1:4567",
        berserkerUpdateRootDir: "E:/userdata/berserker",
        aria2CacheDirectory: "E:/userdata/cache/aria2",
        appVersion: "1.2.3",
      },
    });
    const bootstrap_options = runtime_mocks.constructor_options[0] as {
      appRoot: string;
      builtinRoot: string;
      proxyResolver: { resolveProxy: (url: string) => Promise<string> };
      openDirectory: (path: string) => Promise<void>;
      pickSavePath: (name: string) => Promise<string | null>;
    };
    expect(bootstrap_options).toMatchObject({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app.asar/builtin",
    });
    const proxy = bootstrap_options.proxyResolver.resolveProxy("https://example.com");
    const proxy_request = get_host_request(port, "resolve_proxy");
    port.emit({
      type: "host_response",
      requestId: proxy_request.requestId,
      result: { ok: true, data: "PROXY 127.0.0.1:7890" },
    });
    await expect(proxy).resolves.toBe("PROXY 127.0.0.1:7890");

    const open = bootstrap_options.openDirectory("E:/output");
    const open_request = get_host_request(port, "open_directory");
    port.emit({
      type: "host_response",
      requestId: open_request.requestId,
      result: { ok: false, error: { message: "无法打开目录" } },
    });
    await expect(open).rejects.toThrow("无法打开目录");

    for (const destination of ["E:/结果.md", null]) {
      const saved = bootstrap_options.pickSavePath("结果.md");
      const save_request = get_host_request(port, "pick_save_path");
      expect(save_request.operation).toEqual({ kind: "pick_save_path", defaultName: "结果.md" });
      port.emit({
        type: "host_response",
        requestId: save_request.requestId,
        result: { ok: true, data: destination },
      });
      await expect(saved).resolves.toBe(destination);
    }

    port.emit({ type: "read_app_language", requestId: "language-1" });
    port.emit({
      type: "record_host_diagnostic",
      requestId: "diagnostic-1",
      level: "error",
      messageKey: "app.diagnostic.renderer.process_exited",
      context: { window_kind: "main" },
    });
    port.emit({ type: "stop", requestId: "stop-1" });
    await vi.waitFor(() => expect(port.close).toHaveBeenCalledOnce());

    expect(port.messages).toContainEqual({
      type: "response",
      requestId: "language-1",
      result: { ok: true, data: "EN" },
    });
    expect(runtime_mocks.log_manager.error).toHaveBeenCalledWith(
      "translated:app.diagnostic.renderer.process_exited",
      { source: "electron-main", context: { window_kind: "main" } },
    );
    expect(runtime_mocks.stop).toHaveBeenCalledOnce();
  });

  it("取消宿主等待立即以原始原因结算，迟到响应无效", async () => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app.asar/builtin",
      moduleUrl: import.meta.url,
      workspaceRuntimeDirectory: RUNTIME_DIRECTORY,
      fontsDirectory: "E:/app/fonts",
      port,
    });
    const bootstrap_options = runtime_mocks.constructor_options[0] as {
      proxyResolver: { resolveProxy: (url: string, signal: AbortSignal) => Promise<string> };
    };
    const controller = new AbortController();
    const reason = new Error("用户停止 Agent");
    const proxy = bootstrap_options.proxyResolver.resolveProxy(
      "https://example.com",
      controller.signal,
    );
    const request = get_host_request(port, "resolve_proxy");
    const rejection = expect(proxy).rejects.toBe(reason);
    controller.abort(reason);
    await rejection;
    expect(() =>
      port.emit({
        type: "host_response",
        requestId: request.requestId,
        result: { ok: true, data: null },
      }),
    ).not.toThrow();
    await expect(proxy).rejects.toBe(reason);
  });

  it("runtime 关闭时拒绝尚未结算的保存请求", async () => {
    const port = create_port();
    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app.asar/builtin",
      moduleUrl: import.meta.url,
      workspaceRuntimeDirectory: RUNTIME_DIRECTORY,
      fontsDirectory: "E:/app/fonts",
      port,
    });
    const bootstrap_options = runtime_mocks.constructor_options[0] as {
      openDirectory: (path: string) => Promise<void>;
      pickSavePath: (name: string) => Promise<string | null>;
    };
    const pending = bootstrap_options.pickSavePath("report.md");
    const rejection = expect(pending).rejects.toThrow("Backend runtime is closed.");

    port.emit({ type: "stop", requestId: "stop-pending" });

    await rejection;
    await vi.waitFor(() => expect(port.close).toHaveBeenCalledOnce());
  });

  it("启动失败时发送结构化错误、释放资源并关闭端口", async () => {
    runtime_mocks.start.mockRejectedValueOnce(new Error("端口占用"));
    const port = create_port();

    await run_backend_runtime({
      defaultAppLanguage: "JA",
      appRoot: "E:/app",
      builtinRoot: "E:/app.asar/builtin",
      moduleUrl: import.meta.url,
      workspaceRuntimeDirectory: RUNTIME_DIRECTORY,
      fontsDirectory: "E:/app/fonts",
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

/** 用同步消息投递驱动 worker，保留其向 main 发出的完整消息。 */
function create_port() {
  let listener: ((message: BackendRuntimeMainMessage) => void) | null = null;
  const messages: BackendRuntimeWorkerMessage[] = [];
  return {
    messages,
    postMessage: (message: BackendRuntimeWorkerMessage) => messages.push(message),
    on: (_event: "message", next_listener: (message: BackendRuntimeMainMessage) => void) => {
      listener = next_listener;
    },
    emit: (message: BackendRuntimeMainMessage) => listener?.(message),
    close: vi.fn(),
  } satisfies BackendRuntimePort & {
    messages: BackendRuntimeWorkerMessage[];
    emit: (message: BackendRuntimeMainMessage) => void;
  };
}

/** 按操作类型取得宿主请求，避免测试依赖随机 requestId。 */
function get_host_request(
  port: { messages: BackendRuntimeWorkerMessage[] },
  kind: BackendRuntimeHostOperation["kind"],
): Extract<BackendRuntimeWorkerMessage, { type: "host_request" }> {
  const request = port.messages.findLast(
    (message): message is Extract<BackendRuntimeWorkerMessage, { type: "host_request" }> =>
      message.type === "host_request" && message.operation.kind === kind,
  );
  if (request === undefined) throw new Error(`缺少 ${kind} 宿主请求。`);
  return request;
}
