import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { uv } from "@lg/uv";
import { IMAGE_RESOURCES, model_exists } from "./models.mjs";

// 两个技能从同一用户环境解析 Python。解释器布局变更时，须同步修改 `media/scripts/inference.mjs`。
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
 * 图片与媒体共用宿主 GPU 租约。关闭超时或清理失败时，须保留租约直到宿主回收进程树。
 * 调整收尾时限或租约归还条件时，须同步修改 `media/scripts/inference.mjs`。
 */
const CLOSE_TIMEOUT_MS = 30_000;
const GIB = 1024 ** 3; // 整机 RAM 分档门槛的字节换算单位。
/**
 * 按逻辑核数与整机 RAM 选择 CPU 推理通道数（1/2/3 × 4 线程），
 * 避免逻辑核超订与低内存换页；变更分档门槛时，须同步修改 `media/scripts/inference.mjs`。
 */
const CPU_WORKER_TIERS = Object.freeze([
  { cores: 16, ram: 14 * GIB, workers: 3 }, // 高核大内存开 3 通道（12 线程）。
  { cores: 8, ram: 10 * GIB, workers: 2 }, // 主流中配开 2 通道（8 线程）。
]);
/** 各图片命令启动推理前必须齐备的模型键。 */
const MODEL_REQUIREMENTS = Object.freeze({
  scan: ["bubble", "detection", "recognition", "dictionary"],
  prepare: ["text_mask", "inpaint"],
  edit_regions: ["inpaint"],
  ocr_batch: ["detection", "recognition", "dictionary"],
  audit_residual: ["detection", "recognition", "dictionary"],
});

// 无需本地 ONNX 模型的纯确定性去字策略集合。
const DETERMINISTIC_ERASE_STRATEGIES = new Set([
  "transparent",
  "solid",
  "gradient",
  "alpha_inpaint",
  "cv_inpaint",
  "donor",
]);

/** 按命令与实际参数动态计算本次调用必需的模型键，允许纯确定性 UI 去字在无模型环境下运行。 */
function required_models(command, args) {
  if (command === "edit_regions") {
    const needsTextMask = (args?.edits ?? []).some((e) => e?.create?.kind === "unframed");
    return needsTextMask ? ["text_mask", "inpaint"] : ["inpaint"];
  }
  if (command === "erase_batch") {
    if (args?.requireModels === false) return undefined;
    const jobs = args?.jobs ?? [];
    const needs = new Set();
    for (const job of jobs) {
      for (const reg of job?.regions ?? []) {
        if (reg?.useTextMask) needs.add("text_mask");
        const strategy = reg?.strategy ?? "auto";
        if (!DETERMINISTIC_ERASE_STRATEGIES.has(strategy)) needs.add("inpaint");
      }
    }
    return needs.size ? [...needs] : undefined;
  }
  return MODEL_REQUIREMENTS[command];
}

let shutdown_failure; // 无法确认资源已退出时，本次脚本停止创建推理资源。

/** 按本机硬件返回匹配的 CPU 推理通道数，未达门槛时固定单通道。 */
function cpu_workers() {
  const cores = os.availableParallelism();
  const ram = os.totalmem();
  return CPU_WORKER_TIERS.find((tier) => cores >= tier.cores && ram >= tier.ram)?.workers ?? 1;
}

/** 只校验本次命令需要的模型，缺失时不启动推理，也不触发设备降级。 */
function runtime_config(command, args, device) {
  const keys = required_models(command, args);
  if (!keys) return undefined;
  for (const kind of keys) {
    if (!model_exists(ws.modelsDirectory, IMAGE_RESOURCES[kind])) {
      throw new Error(`Image model missing (${kind}); call prepare_models first`);
    }
  }
  return {
    device,
    workers: cpu_workers(),
    host_dir: path.dirname(process.execPath),
    ep_cache_dir: path.join(uv.directory, ".webgpu-ep"),
    models: Object.fromEntries(
      Object.entries(IMAGE_RESOURCES).map(([key, model]) => [
        key,
        path.join(ws.modelsDirectory, model.file),
      ]),
    ),
  };
}

/** Python 逐条处理命令，只有 WebGPU 会话需要在首个模型加载前等宿主授权。 */
class Helper {
  release; // 正常退出后归还租约，降级时收到通知就提前归还。
  failure; // 保留子进程和管道的原始错误。

  /** 隔离宿主 Python 配置，禁写技能目录，管道固定使用 UTF-8。 */
  constructor(device) {
    this.device = device;
    const script = fileURLToPath(new URL("./helper.py", import.meta.url));
    this.child = spawn(python(), ["-I", "-B", "-X", "utf8", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.closed = new Promise((resolve) => {
      this.child.once("close", resolve);
      // spawn 异步失败时 Node 不保证触发 close，避免 close() 空等超时。
      this.child.once("error", () => resolve(null));
    });
    // 子进程或管道出错时唤醒等待下一条消息的调用者。
    const fail = (error) => {
      this.failure ??= error;
      this.child.kill();
    };
    this.child.once("error", fail);
    this.child.stdin.on("error", fail);
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on("error", fail);
    this.lines = lines[Symbol.asyncIterator]();
  }

  /** 空闲时不阻止 beforeExit，收尾前恢复引用以等待原生进程退出。 */
  set_idle(idle) {
    const method = idle ? "unref" : "ref";
    for (const handle of [this.child, this.child.stdin, this.child.stdout]) handle[method]();
  }

  /** 同一进程没有并发命令，按行等待即可保证租约操作先于下一条消息完成。 */
  async run(command, args, runtime) {
    this.child.stdin.write(`${JSON.stringify({ command, args, runtime })}\n`);
    for (;;) {
      const { value, done } = await this.lines.next();
      if (done)
        throw this.failure ?? new Error(`Python helper exited during ${command}; see stderr.`);
      const msg = JSON.parse(value);
      if ("result" in msg) return msg.result;
      if ("error" in msg) throw new Error(msg.error);
      if (msg.event === "log") {
        console.log(msg.text);
      } else if (msg.event === "acquire_gpu") {
        this.release = await ws.acquireResource("gpu");
        this.child.stdin.write('{"lease_ack":true}\n');
      } else if (msg.event === "release_gpu") {
        await this.release_gpu();
      } else {
        throw new Error(`Unknown helper event: ${msg.event}`);
      }
    }
  }

  /** 归还失败时停止创建推理资源，由宿主回收进程树。 */
  async release_gpu() {
    const release = this.release;
    this.release = undefined;
    try {
      await release?.();
    } catch (error) {
      shutdown_failure = error;
      throw error;
    }
  }

  /** 等到进程和管道都已关闭再归还租约，超时后交由宿主兜底。 */
  async close(failed = false) {
    this.child.stdin.end();
    const timer = setTimeout(() => {
      shutdown_failure = new Error("Inference helper did not close; the host must end this run.");
      this.child.kill();
    }, CLOSE_TIMEOUT_MS);
    const code = await this.closed;
    clearTimeout(timer);
    if (shutdown_failure) throw shutdown_failure;
    await this.release_gpu();
    if (failed) return; // 失败命令的原始异常比随后的进程退出码更具体。
    if (this.failure) throw this.failure;
    if (code !== 0) throw new Error(`Python helper exited with code ${code}`);
  }
}

let tail = Promise.resolve(); // 串行化全部图片作业命令的队尾 Promise
let active_session; // 跨图片命令复用的 Python 进程

/** 排空并彻底关闭当前常驻推理会话。 */
async function close_active_session(failed = false) {
  const session = active_session;
  active_session = undefined;
  session.set_idle(false);
  await session.close(failed);
}

// 脚本事件循环自然排空时自动有序释放 Python 会话与 GPU 租约，无需调用方手动 close。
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

/** 图片作业按调用顺序串行；同设备策略下跨调用复用常驻 Python 推理进程。 */
export function pixels(command, args, device = "auto") {
  if (device !== "auto" && device !== "cpu")
    throw new Error("Invalid image device; expected 'auto' or 'cpu'");
  const result = tail.then(async () => {
    if (shutdown_failure) throw shutdown_failure;
    const runtime = runtime_config(command, args, device);
    if (
      active_session &&
      (active_session.failure ||
        active_session.child.exitCode !== null ||
        (runtime && active_session.device !== device))
    ) {
      await close_active_session();
    }
    active_session ??= new Helper(device);
    active_session.set_idle(false);
    try {
      const value = await active_session.run(command, args, runtime);
      active_session.set_idle(true);
      return value;
    } catch (error) {
      await close_active_session(true);
      throw error;
    }
  });
  tail = result.catch(() => undefined); // 调用者接收错误，队列仅负责顺序。
  return result;
}
