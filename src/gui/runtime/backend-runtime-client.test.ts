import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BackendRuntimeMainMessage,
  BackendRuntimeReady,
  BackendRuntimeWorkerMessage,
} from "../../shared/backend-runtime";
import { BackendRuntimeClient } from "./backend-runtime-client";
import type { PDFHost } from "../../shared/pdf";
import type { ImageTextHost } from "../../shared/image-text";
import type { AgentImageHost } from "../../shared/agent-image";

const worker_threads_mock = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  class FakeWorker extends EventEmitter {
    static instances: FakeWorker[] = [];
    readonly posted_messages: BackendRuntimeMainMessage[] = [];
    readonly worker_data: unknown;
    terminate_count = 0;

    constructor(_entry_url: URL, options: { workerData: unknown }) {
      super();
      this.worker_data = options.workerData;
      FakeWorker.instances.push(this);
    }
    postMessage(message: BackendRuntimeMainMessage): void {
      this.posted_messages.push(message);
    }
    async terminate(): Promise<number> {
      this.terminate_count += 1;
      this.emit("exit", 0);
      return 0;
    }
  }
  return { FakeWorker };
});

vi.mock("node:worker_threads", () => ({ Worker: worker_threads_mock.FakeWorker }));

const READY: BackendRuntimeReady = {
  apiBaseUrl: "http://127.0.0.1:4567",
  berserkerUpdateRootDir: "E:/userdata/berserker",
  appVersion: "1.2.3",
};

describe("BackendRuntimeClient", () => {
  beforeEach(() => {
    worker_threads_mock.FakeWorker.instances.length = 0;
  });

  it("启动后按 requestId 结算控制请求，幂等停止并正常终止 worker", async () => {
    const { client, on_unexpected_exit } = create_client();
    const start = client.start();
    const worker = get_worker();
    worker.emit("message", { type: "ready", data: READY } satisfies BackendRuntimeWorkerMessage);
    await expect(start).resolves.toEqual(READY);

    const language = client.readAppLanguage();
    const req = get_last_request(worker, "read_app_language");
    worker.emit("message", {
      type: "response",
      requestId: req.requestId,
      result: { ok: true, data: "EN" },
    } satisfies BackendRuntimeWorkerMessage);
    await expect(language).resolves.toBe("EN");

    const stop = client.stop();
    expect(client.stop()).toBe(stop);
    const stop_req = get_last_request(worker, "stop");
    worker.emit("message", {
      type: "response",
      requestId: stop_req.requestId,
      result: { ok: true, data: null },
    } satisfies BackendRuntimeWorkerMessage);
    await expect(stop).resolves.toBeUndefined();
    expect(worker.terminate_count).toBe(1);
    expect(on_unexpected_exit).not.toHaveBeenCalled();
  });

  it("宿主回调通道回传二进制与失败诊断，取消与 worker 退出均中止进行中的宿主操作", async () => {
    const signals: AbortSignal[] = [];
    const abortable = async (_op: unknown, signal?: AbortSignal) => {
      signals.push(signal!);
      return await new Promise<never>((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
      );
    };
    const pdf_host = vi
      .fn<PDFHost>()
      .mockResolvedValueOnce(new Uint8Array([1, 2, 3]))
      .mockImplementation(abortable);
    const image = {
      bytes: new Uint8Array([1, 2]),
      width: 2,
      height: 1,
    };
    const image_host = vi
      .fn<AgentImageHost>()
      .mockResolvedValueOnce(image)
      .mockImplementation(abortable);

    const fonts = [{ family: "KaiTi", styles: ["Regular"], fullNames: ["楷体"] }];
    const image_text_host = vi.fn(async () => fonts) as unknown as ImageTextHost;

    const { client } = create_client(pdf_host, image_host, image_text_host);
    const start = client.start();
    const worker = get_worker();
    worker.emit("message", { type: "ready", data: READY } satisfies BackendRuntimeWorkerMessage);
    await start;

    const send = (
      requestId: string,
      operation: Extract<BackendRuntimeWorkerMessage, { type: "host_request" }>["operation"],
    ) =>
      worker.emit("message", {
        type: "host_request",
        requestId,
        operation,
      } satisfies BackendRuntimeWorkerMessage);

    send("pdf-ok", { kind: "print_pdf", html: "<p>译文</p>" });
    send("img-ok", {
      kind: "prepare_image",
      bytes: new Uint8Array([1]),
      mimeType: "image/png",
      outputMimeType: "image/webp",
    });
    send("fonts-ok", { kind: "list_image_text_fonts" });
    send("open-err", { kind: "open_directory", path: "E:/output" });
    await vi.waitFor(() => expect(worker.posted_messages).toHaveLength(4));
    expect(worker.posted_messages).toEqual(
      expect.arrayContaining([
        {
          type: "host_response",
          requestId: "pdf-ok",
          result: { ok: true, data: new Uint8Array([1, 2, 3]) },
        },
        { type: "host_response", requestId: "img-ok", result: { ok: true, data: image } },
        { type: "host_response", requestId: "fonts-ok", result: { ok: true, data: fonts } },
        {
          type: "host_response",
          requestId: "open-err",
          result: { ok: false, error: expect.objectContaining({ message: "无法打开目录" }) },
        },
      ]),
    );

    send("cancel-pdf", { kind: "print_pdf", html: "<p>x</p>" });
    worker.emit("message", {
      type: "host_cancel",
      requestId: "cancel-pdf",
    } satisfies BackendRuntimeWorkerMessage);
    await vi.waitFor(() =>
      expect(worker.posted_messages).toContainEqual(
        expect.objectContaining({
          requestId: "cancel-pdf",
          result: expect.objectContaining({ ok: false }),
        }),
      ),
    );
    expect(signals[0]?.aborted).toBe(true);

    send("exit-img", {
      kind: "prepare_image",
      bytes: new Uint8Array([1]),
      mimeType: "image/png",
      outputMimeType: "image/webp",
    });
    worker.emit("exit", 1);
    expect(signals[1]?.aborted).toBe(true);
  });

  it("区分启动失败、主动停止中断与 ready 后意外退出，不重复上报异常", async () => {
    // 1) 启动失败只拒绝 start，不触发意外退出回调。
    const boot = create_client();
    const start_fail = boot.client.start();
    const boot_worker = get_worker();
    boot_worker.emit("message", {
      type: "start_failed",
      error: { message: "启动失败" },
    } satisfies BackendRuntimeWorkerMessage);
    boot_worker.emit("exit", 0);
    await expect(start_fail).rejects.toThrow("启动失败");
    expect(boot.on_unexpected_exit).not.toHaveBeenCalled();

    // 2) ready 后 error 先于 exit 到达：立刻关闭入口、拒绝在途请求且只上报一次。
    const crash = create_client();
    const crash_start = crash.client.start();
    const crash_worker = get_worker();
    crash_worker.emit("message", {
      type: "ready",
      data: READY,
    } satisfies BackendRuntimeWorkerMessage);
    await crash_start;
    const pending = crash.client.readAppLanguage();
    crash_worker.emit("error", new Error("worker error"));
    await expect(pending).rejects.toThrow("worker error");
    await expect(crash.client.readAppLanguage()).rejects.toThrow(
      "Backend runtime worker has not started.",
    );
    crash_worker.emit("exit", 1);
    expect(crash.on_unexpected_exit).toHaveBeenCalledTimes(1);

    // 3) 主动 stop 期间提前 exit：拒绝 stop 且不误报意外退出。
    const stopping = create_client();
    const stop_start = stopping.client.start();
    const stop_worker = get_worker();
    stop_worker.emit("message", {
      type: "ready",
      data: READY,
    } satisfies BackendRuntimeWorkerMessage);
    await stop_start;
    const stop_promise = stopping.client.stop();
    stop_worker.emit("exit", 0);
    await expect(stop_promise).rejects.toThrow("Backend runtime worker exited: 0.");
    expect(stopping.on_unexpected_exit).not.toHaveBeenCalled();
  });
});

function create_client(
  pdfHost?: PDFHost,
  imageHost: AgentImageHost = async () => {
    throw new Error("unexpected");
  },
  imageTextHost?: ImageTextHost,
) {
  const on_unexpected_exit = vi.fn();
  return {
    client: new BackendRuntimeClient({
      workerEntryUrl: new URL("file:///worker.js"),
      appRoot: "E:/app",
      defaultAppLanguage: "JA",
      resources: {
        builtinRoot: "E:/app.asar/builtin",
        fontsDirectory: "E:/fonts",
        binDirectory: "E:/bin",
        backendParsersDirectory: "E:/backend-parsers",
        agentNpmCliDirectory: "E:/agent-npm-cli",
        agentRuntimeDirectory: "E:/agent-runtime",
      },
      resolveProxy: vi.fn(async () => "DIRECT"),
      openDirectory: vi.fn(async () => {
        throw new Error("无法打开目录");
      }),
      pickSavePath: vi.fn(async () => null),
      ...(pdfHost === undefined ? {} : { pdfHost }),
      ...(imageTextHost === undefined ? {} : { imageTextHost }),
      imageHost,
      onUnexpectedExit: on_unexpected_exit,
    }),
    on_unexpected_exit,
  };
}

function get_worker() {
  return worker_threads_mock.FakeWorker.instances.at(-1)!;
}

function get_last_request<TType extends BackendRuntimeMainMessage["type"]>(
  worker: InstanceType<typeof worker_threads_mock.FakeWorker>,
  type: TType,
): Extract<BackendRuntimeMainMessage, { type: TType }> {
  return worker.posted_messages.findLast(
    (m): m is Extract<BackendRuntimeMainMessage, { type: TType }> => m.type === type,
  )!;
}
