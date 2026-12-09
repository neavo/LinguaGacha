import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encode_frame, FrameReader } from "./channel.mjs";
import { IMAGE_RESOURCES, model_exists } from "./models.mjs";
import { createRequire } from "node:module";
import path from "node:path";
import { npm } from "@lg/npm";
import { uv } from "@lg/uv";
import { existsSync } from "node:fs";
const ORT_PACKAGE = "onnxruntime-node";

// 两个技能从同一用户环境解析 ORT 和 Python。安装根或解释器布局变更时，须同步修改 `media/scripts/inference.mjs`。
/** 根线程只解析 ORT，原生模块始终在 Worker 中导入。 */
function ort_entry() {
  const root = path.join(npm.directory, "node_modules", ORT_PACKAGE);
  const entry = createRequire(path.join(npm.directory, "package.json")).resolve(ORT_PACKAGE);
  const relative = path.relative(root, entry);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`${ORT_PACKAGE} resolved outside the shared npm project: ${entry}`);
  return pathToFileURL(entry).href;
}

/** 使用显式准备的共享解释器，计算期间不安装或同步依赖。 */
function python() {
  const executable = path.join(
    uv.directory,
    ".venv",
    ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]),
  );
  if (!existsSync(executable))
    throw new Error(
      `Python environment is missing: ${executable}; run uv sync --inexact through @lg/uv first.`,
    );
  return executable;
}

/**
 * 图片与媒体共用宿主 GPU 租约。关闭超时或会话释放失败时，须保留租约直到宿主回收进程树。
 * 调整收尾时限、租约归还或 `DeviceFailure` 的回退条件时，须同步修改 `media/scripts/inference.mjs`。
 */
const CLOSE_TIMEOUT_MS = 30_000;

/** GPU 通道执行失败。调用者在安全收尾后决定是否改用 CPU。 */
export class DeviceFailure extends Error {
  name = "DeviceFailure";
}

/** 一次图片作业复用一个 Worker，多个在途请求按编号结算。 */
class ImageWorker {
  pending = new Map();
  next = 0;
  failure;
  closing;
  shutdown_error;

  constructor(config) {
    this.gpu = config.device === "webgpu";
    try {
      this.worker = new Worker(new URL("./worker.mjs", import.meta.url), { workerData: config });
    } catch (error) {
      throw this.attribute(error);
    }
    this.exited = new Promise((resolve) => this.worker.once("exit", resolve));
    this.worker.on("message", (reply) => this.settle(reply));
    this.worker.on("error", (error) => {
      if (this.closing) this.shutdown_error = error;
      this.fail(this.attribute(error));
    });
    void this.exited.then((code) => {
      if (!this.closing || this.pending.size)
        this.fail(this.attribute(new Error(`Inference worker exited (${code}).`)));
    });
  }

  /** 帧载荷由 FrameReader 独占，可直接交给推理线程。 */
  request(header, payload) {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.next++;
    const reply = Promise.withResolvers();
    this.pending.set(id, reply);
    try {
      this.worker.postMessage(
        { type: "infer", id, kind: header.kind, header, payload: payload.buffer },
        [payload.buffer],
      );
    } catch (error) {
      this.fail(this.attribute(error));
    }
    return reply.promise;
  }

  /** GPU 错误保留设备归因，收尾错误另行传给宿主。 */
  attribute(error) {
    return this.gpu ? new DeviceFailure(error.message, { cause: error }) : error;
  }

  /** 只将应答交给对应请求。 */
  settle(reply) {
    const request = this.pending.get(reply.id);
    if (!request) return this.fail(new Error(`Unknown inference worker reply: ${reply.id}`));
    this.pending.delete(reply.id);
    if ("error" in reply) {
      const error = this.attribute(new Error(reply.error));
      request.reject(error);
      if (this.gpu) this.fail(error);
    } else request.resolve(reply);
  }

  /** 线程失败时，Python 端等待的每条请求都须结算。 */
  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.close().catch(() => undefined); // 作业退出时再次等待同一关闭结果。
  }

  /** 收到 exit 才确认原生资源收尾。超时后由宿主回收整棵进程树。 */
  close() {
    this.closing ??= (async () => {
      this.worker.postMessage({ type: "close" });
      let timer;
      try {
        const code = await Promise.race([
          this.exited,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Inference worker close timed out.")),
              CLOSE_TIMEOUT_MS,
            );
          }),
        ]);
        if (this.shutdown_error) throw this.shutdown_error;
        if (code !== 0 && !this.failure)
          throw new Error(`Inference worker failed to close: ${code}`);
      } finally {
        clearTimeout(timer);
      }
    })();
    return this.closing;
  }
}

let shutdown_failure; // 无法确认资源已退出时，本次脚本停止创建推理资源。

/** 关闭失败阻止本技能续跑，避免旧 Worker 与新操作争用。 */
async function close_inference(resource) {
  try {
    await resource.close();
  } catch (cause) {
    shutdown_failure = new Error(
      "Inference resources could not close; the host must end this run.",
      { cause },
    );
    throw shutdown_failure;
  }
}
/** 桥接固定 helper 的推理请求，返回前等待进程及全部在途作业收尾。 */
async function run_helper(command, job, infer) {
  if (shutdown_failure) throw shutdown_failure;
  // 作业正文走载荷；启动前完成编码，非法输入不能留下等待首帧的子进程。
  const request = encode_frame({ command }, Buffer.from(JSON.stringify(job)));
  // -I 隔离宿主配置，-B 保护应用源码，-X utf8 让日志在任何代码页下都是 UTF-8。
  const script_path = fileURLToPath(new URL("./helper.py", import.meta.url));
  const child = spawn(python(), ["-I", "-B", "-X", "utf8", script_path], {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const reader = new FrameReader();
  const operations = new Set(); // helper 提前退出也必须等待所有原生作业实际收尾。
  let result, failure;
  let stopping;
  const fail = (error) => {
    failure ??= error;
    child.kill();
  };
  /** 通道结束后留出时间清理原生资源。超时交给工作区监管器收尾。 */
  const wait_for_exit = () => {
    stopping ??= setTimeout(() => {
      shutdown_failure = new Error("Inference helper did not close; the host must end this run.", {
        cause: failure,
      });
      child.kill();
    }, CLOSE_TIMEOUT_MS);
  };
  const write = (header, payload) => {
    if (child.stdin.writable)
      for (const part of encode_frame(header, payload && new Uint8Array(payload)))
        child.stdin.write(part);
  };
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("data", (chunk) => {
    try {
      for (const { header, payload } of reader.push(chunk)) {
        if ("error" in header) {
          fail(new Error(String(header.error)));
          continue;
        }
        if ("result" in header) {
          result = { value: JSON.parse(Buffer.from(payload).toString("utf8")) };
          child.stdin.end(); // helper 的读线程随 EOF 结束后自然退出。
          wait_for_exit();
          continue;
        }
        const { id } = header;
        if (!infer)
          throw new Error(`Unexpected inference helper request: ${JSON.stringify(header)}`);
        const operation = infer(header, payload)
          .then(
            (reply) => write({ ...reply.header, id }, reply.payload),
            (error) => {
              failure ??= error;
              write({ id, error: error instanceof Error ? error.message : String(error) });
              wait_for_exit();
            },
          )
          .catch(fail)
          .finally(() => operations.delete(operation));
        operations.add(operation);
      }
    } catch (error) {
      fail(error);
    }
  });
  try {
    for (const part of request) child.stdin.write(part);
  } catch (error) {
    fail(error);
  }
  const code = await closed;
  await Promise.allSettled(operations);
  clearTimeout(stopping);
  if (shutdown_failure) throw shutdown_failure;
  if (failure !== undefined) throw failure;
  reader.end();
  if (code !== 0 || !result)
    throw new Error(`${script_path} ${command} failed (${code}); see the log.`);
  return result.value;
}

let tail = Promise.resolve();

/** 图片作业按调用顺序串行。扫描与准备在单次作业中按需创建并复用图片 Worker。 */
export function pixels(command, args, device = "cpu") {
  if (device !== "cpu" && device !== "gpu") throw new Error("Invalid image device");
  const result = tail.then(async () => {
    if (shutdown_failure) throw shutdown_failure;
    const release = device === "gpu" ? await ws.acquireResource("gpu") : undefined;
    const checked = new Set(); // 同一作业按首次使用检查模型，保留缺失文件的明确报错。
    const needsModels = command === "scan" || command === "prepare" || command === "edit_regions";
    let client;
    try {
      return await run_helper(
        command,
        args,
        needsModels &&
          (async (header, payload) => {
            const kind = header.kind;
            if (!checked.has(kind)) {
              if (!Object.hasOwn(IMAGE_RESOURCES, kind) || kind === "dictionary")
                throw new Error("Unknown image inference request");
              if (!model_exists(ws.modelsDirectory, IMAGE_RESOURCES[kind]))
                throw new Error(`Image model missing (${kind}); call prepare_models first`);
              if (
                kind === "recognition" &&
                !model_exists(ws.modelsDirectory, IMAGE_RESOURCES.dictionary)
              )
                throw new Error("Image model missing (dictionary); call prepare_models first");
              checked.add(kind);
            }
            client ??= new ImageWorker({
              ort: ort_entry(),
              device: device === "gpu" ? "webgpu" : "cpu",
              models: Object.fromEntries(
                Object.entries(IMAGE_RESOURCES).map(([key, model]) => [
                  key,
                  path.join(ws.modelsDirectory, model.file),
                ]),
              ),
            });
            return client.request(header, payload);
          }),
      );
    } finally {
      if (client) await close_inference(client);
      if (!shutdown_failure) await release?.();
    }
  });
  tail = result.catch(() => undefined); // 调用者接收错误，队列仅负责顺序。
  return result;
}
