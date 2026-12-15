import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encode_frame, FrameReader } from "./channel.mjs";
import { IMAGE_RESOURCES, model_exists } from "./models.mjs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { npm } from "@lg/npm";
import { uv } from "@lg/uv";
import { existsSync } from "node:fs";
const ORT_PACKAGE = "onnxruntime-node"; // 与 media 技能共用的 ONNX Runtime 原生包名。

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

const CPU_PRIMARY_MAX_WORKERS = 2; // CPU 模式下主推理通道的并发 Worker 上限（双份 LaMa 约增 500 MB 内存）。
const CPU_PRIMARY_MIN_CORES = 8; // 启用双主 Worker 所需的最小逻辑核数。
const CPU_PRIMARY_MIN_FREE_BYTES = 4 * 1024 ** 3; // 启用双主 Worker 所需的最小空闲内存（4 GiB）。

// 多 Worker 并行时关闭线程自旋以防互相空转抢核，并将非规格化浮点置零。
const CPU_SESSION_EXTRA = Object.freeze({
  session: {
    intra_op: { allow_spinning: "0" },
    set_denormal_as_zero: "1",
  },
});

// 动态分辨率轻量模型固定卸载到独立 CPU 通道，避免阻塞 GPU 或触发 WebGPU 反复重编译着色器。
const CPU_ONLY_KINDS = new Set(["recognition", "text_mask"]);

/** GPU 通道执行失败。调用者在安全收尾后决定是否改用 CPU。 */
export class DeviceFailure extends Error {
  name = "DeviceFailure";
}

/** 同一次脚本进程内复用一个 Worker，多个在途请求按编号结算。 */
class ImageWorker {
  pending = new Map(); // 在途推理请求表（请求编号 -> Promise 句柄）
  next = 0; // 递增请求编号，用于关联应答帧
  failure; // 首个致命错误，后续请求直接拒绝
  closing; // 单次关闭 Promise，避免重复发送 close
  shutdown_error; // 关闭阶段捕获到的 Worker 异常

  /** 启动推理线程并挂载消息、错误与退出监听。 */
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

  /** 空闲时取消保活引用，使脚本自然排空并触发 beforeExit 优雅收尾。 */
  set_idle(idle) {
    if (idle) this.worker.unref();
    else this.worker.ref();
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
    this.close().catch(() => undefined); // 会话退出时再次等待同一关闭结果。
  }

  /** 收到 exit 才确认原生资源收尾。超时后由宿主回收整棵进程树。 */
  close() {
    this.closing ??= (async () => {
      this.worker.ref();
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

/** 脚本进程内常驻的 Python helper 与按需懒创建的推理 Worker，统一持有设备与 GPU 租约。 */
class HelperSession {
  reader = new FrameReader(); // 增量解析 helper stdout 二进制帧
  checked = new Set(); // 本会话已校验存在的模型类别
  operations = new Set(); // 在途推理 Promise 集合，关闭前统一排空
  workers = new Map(); // 通道名（primary<n> / cpu_light）-> 按需懒创建的 ImageWorker
  active; // 当前在途作业命令句柄（同时最多一条）
  fatal; // 不可恢复的会话级错误（含 GPU 设备故障）
  closing; // 单次关闭 Promise
  exited = false; // helper 子进程是否已触发 close

  /** 拉起隔离模式 Python helper 并绑定标准流与退出清理。 */
  constructor(device, release) {
    this.device = device;
    this.release = release;
    // GPU 严格单 Worker 独占租约；CPU 在核数与内存充裕时最多按需扩至 2 个主 Worker。
    this.primary_limit =
      device === "cpu" &&
      os.availableParallelism() >= CPU_PRIMARY_MIN_CORES &&
      os.freemem() >= CPU_PRIMARY_MIN_FREE_BYTES
        ? CPU_PRIMARY_MAX_WORKERS
        : 1;
    // -I 隔离宿主配置，-B 保护应用源码，-X utf8 让日志在任何代码页下都是 UTF-8。
    this.script_path = fileURLToPath(new URL("./helper.py", import.meta.url));
    this.child = spawn(python(), ["-I", "-B", "-X", "utf8", this.script_path], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.closed = new Promise((resolve) => {
      this.child.once("close", (code) => {
        this.exited = true;
        if (!this.closing) {
          this.abort_session(new Error(`${this.script_path} exited unexpectedly (${code}).`));
        }
        resolve(code);
      });
    });
    this.child.once("error", (error) => this.abort_session(error));
    this.child.stdin.on("error", (error) => this.abort_session(error));
    this.child.stdout.on("data", (chunk) => this.on_data(chunk));
  }

  /** 会话已退出、遇不可恢复错误或正在关闭时不可继续复用。 */
  get dead() {
    return this.exited || this.fatal !== undefined || this.closing !== undefined;
  }

  /** 取出并清空当前在途命令句柄，避免重复结算。 */
  take_active() {
    const current = this.active;
    this.active = undefined;
    return current;
  }

  /** 空闲时取消保活，避免常驻子进程与 Worker 阻止主脚本自然触发 beforeExit。 */
  set_idle(idle) {
    if (idle) {
      this.child.unref();
      this.child.stdin.unref?.();
      this.child.stdout.unref?.();
    } else {
      this.child.ref();
      this.child.stdin.ref?.();
      this.child.stdout.ref?.();
    }
    for (const worker of this.workers.values()) worker.set_idle(idle);
  }

  /** 写入一帧到常驻 Python helper；写入失败视为会话不可恢复。 */
  write_frame(header, payload) {
    if (!this.child.stdin.writable) return;
    for (const part of encode_frame(header, payload && new Uint8Array(payload)))
      this.child.stdin.write(part);
  }

  /** 不可恢复错误中止当前在途命令并终止子进程。 */
  abort_session(error) {
    this.fatal ??= error;
    this.take_active()?.reject(this.fatal);
    if (!this.exited) this.child.kill();
  }

  /** 选择主推理通道：优先复用空闲 Worker（串行操作不重复加载重模型），均忙时按需懒扩或选在途最少者。 */
  select_primary_lane() {
    let chosen;
    let chosen_load = Infinity;
    for (let i = 0; i < this.primary_limit; i++) {
      const lane = `primary${i}`;
      const worker = this.workers.get(lane);
      if (!worker || worker.pending.size === 0) return lane;
      if (worker.pending.size < chosen_load) {
        chosen = lane;
        chosen_load = worker.pending.size;
      }
    }
    return chosen;
  }

  /** 校验模型文件并按通道懒创建推理 Worker；动态尺寸轻量模型固定卸载到独立 CPU 通道。 */
  async infer(header, payload) {
    const kind = header.kind;
    if (!this.checked.has(kind)) {
      if (!Object.hasOwn(IMAGE_RESOURCES, kind) || kind === "dictionary")
        throw new Error("Unknown image inference request");
      if (!model_exists(ws.modelsDirectory, IMAGE_RESOURCES[kind]))
        throw new Error(`Image model missing (${kind}); call prepare_models first`);
      if (kind === "recognition" && !model_exists(ws.modelsDirectory, IMAGE_RESOURCES.dictionary))
        throw new Error("Image model missing (dictionary); call prepare_models first");
      this.checked.add(kind);
    }
    const cpu_only = CPU_ONLY_KINDS.has(kind);
    const lane = cpu_only ? "cpu_light" : this.select_primary_lane();
    let worker = this.workers.get(lane);
    if (!worker) {
      const device = !cpu_only && this.device === "gpu" ? "webgpu" : "cpu";
      worker = new ImageWorker({
        ort: ort_entry(),
        device,
        ...(device === "cpu" ? { extra: CPU_SESSION_EXTRA } : {}),
        models: Object.fromEntries(
          Object.entries(IMAGE_RESOURCES).map(([key, model]) => [
            key,
            path.join(ws.modelsDirectory, model.file),
          ]),
        ),
      });
      this.workers.set(lane, worker);
    }
    return worker.request(header, payload);
  }

  /** 解析管道帧并分发到命令结果或推理 Worker。 */
  on_data(chunk) {
    try {
      for (const { header, payload } of this.reader.push(chunk)) {
        if ("error" in header) {
          const error = this.fatal ?? new Error(String(header.error));
          const current = this.take_active();
          if (current) current.reject(error);
          else this.abort_session(error);
          continue;
        }
        if ("result" in header) {
          const value = JSON.parse(Buffer.from(payload).toString("utf8"));
          const current = this.take_active();
          if (!current) {
            this.abort_session(new Error("Unexpected helper result without active command."));
            continue;
          }
          current.resolve(value);
          continue;
        }
        const { id } = header;
        if (!this.active?.needs_models) {
          this.abort_session(
            new Error(`Unexpected inference helper request: ${JSON.stringify(header)}`),
          );
          continue;
        }
        const operation = this.infer(header, payload)
          .then(
            (reply) => this.write_frame({ ...reply.header, id }, reply.payload),
            (error) => {
              // 模型或设备故障须终止本会话以释放 GPU 租约，先回写错误帧让 Python 结束当前命令。
              this.fatal ??= error;
              this.write_frame({
                id,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          )
          .catch((error) => this.abort_session(error))
          .finally(() => this.operations.delete(operation));
        this.operations.add(operation);
      }
    } catch (error) {
      this.abort_session(error);
    }
  }

  /** 在常驻进程上顺序执行一条作业命令。 */
  async run(command, args, needs_models) {
    if (this.dead) throw this.fatal ?? new Error("Image helper session is closed.");
    // 启动前完成帧编码，非法输入不会破坏常驻会话状态。
    const request = encode_frame({ command }, Buffer.from(JSON.stringify(args)));
    this.set_idle(false);
    const pending = Promise.withResolvers();
    this.active = { needs_models, resolve: pending.resolve, reject: pending.reject };
    try {
      for (const part of request) this.child.stdin.write(part);
    } catch (error) {
      this.abort_session(error);
    }
    try {
      return await pending.promise;
    } finally {
      await Promise.allSettled(this.operations);
    }
  }

  /** 关闭 Python 子进程与推理 Worker，确认原生资源收尾后归还 GPU 租约。 */
  close() {
    this.closing ??= (async () => {
      this.set_idle(false);
      let stopping;
      try {
        if (!this.exited) {
          if (this.child.stdin.writable) this.child.stdin.end();
          stopping = setTimeout(() => {
            shutdown_failure = new Error(
              "Inference helper did not close; the host must end this run.",
              { cause: this.fatal },
            );
            this.child.kill();
          }, CLOSE_TIMEOUT_MS);
        }
        await this.closed;
        await Promise.allSettled(this.operations);
      } finally {
        clearTimeout(stopping);
      }
      await Promise.allSettled(
        Array.from(this.workers.values(), (worker) => close_inference(worker)),
      );
      if (shutdown_failure) throw shutdown_failure;
      await this.release?.();
    })();
    return this.closing;
  }
}

let tail = Promise.resolve(); // 串行化全部图片作业命令的队尾 Promise
let active_session; // 当前复用的常驻 HelperSession 实例

/** 排空并彻底关闭当前常驻推理会话。 */
async function close_active_session() {
  const session = active_session;
  active_session = undefined;
  if (session) await session.close();
}

// 脚本事件循环自然排空时自动有序释放 Worker、Python 与 GPU 租约，无需调用方手动 close。
process.on("beforeExit", () => {
  if (active_session && !shutdown_failure) {
    void close_active_session().catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.exitCode = 1;
    });
  }
});

/** 图片作业按调用顺序串行；同设备下跨调用复用常驻 Python 与推理 Worker。 */
export function pixels(command, args, device = "cpu") {
  if (device !== "cpu" && device !== "gpu") throw new Error("Invalid image device");
  const result = tail.then(async () => {
    if (shutdown_failure) throw shutdown_failure;
    const needs_models = command === "scan" || command === "prepare" || command === "edit_regions";
    if (active_session && (active_session.device !== device || active_session.dead)) {
      await close_active_session();
    }
    if (!active_session) {
      const release = device === "gpu" ? await ws.acquireResource("gpu") : undefined;
      try {
        active_session = new HelperSession(device, release);
      } catch (error) {
        await release?.();
        throw error;
      }
    }
    const session = active_session;
    try {
      return await session.run(command, args, needs_models);
    } finally {
      if (session.dead) await close_active_session();
      else session.set_idle(true);
    }
  });
  tail = result.catch(() => undefined); // 调用者接收错误，队列仅负责顺序。
  return result;
}
