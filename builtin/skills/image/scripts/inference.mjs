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
 * 图片与媒体共用宿主 GPU 租约。只有进程退出或主动放弃 GPU 后才能归还租约。
 * 调整探测信号、降级条件或租约收尾时，须同步修改 `media/scripts/inference.mjs`。
 */
const CLOSE_TIMEOUT_MS = 30_000; // 关闭常驻 Python 推理进程的等待超时。
const MAX_SHORT_EXIT_CODE = 0xffff; // 短退出码保留十进制，便于与 Python 的退出码对照。
const DEVICE_PATTERN = /^(?:auto|cpu|gpu:(?:0|[1-9]\d*))$/u; // 与 Python 侧一致的设备参数格式。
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
  scan: ["layout"],
  prepare: ["text_mask", "inpaint"],
  edit_regions: ["text_mask", "inpaint"],
});

/** 校验推理设备参数，只接受 `auto`、`cpu` 或 0 基非负整数 `gpu:<序号>`。 */
export function validate_device(device) {
  if (typeof device !== "string" || !DEVICE_PATTERN.test(device)) {
    throw new Error("Invalid image device; expected 'auto', 'cpu', or 'gpu:<index>'");
  }
}

let shutdown_failure; // 无法确认资源已退出时，本次脚本停止创建推理资源。
let webgpu_fallback; // 仅本次脚本的自动选卡请求沿用原生崩溃原因。

/** 进程已退出且租约已归还，调用方可以从干净的输入重跑一次。 */
class WebGpuExit extends Error {}

/** 保留信号名，Windows 异常码按系统诊断常用的无符号十六进制显示。 */
function exit_reason(code, signal) {
  if (signal) return `原生进程被信号中止（${signal}）`;
  const status =
    code < 0 || code > MAX_SHORT_EXIT_CODE ? `0x${(code >>> 0).toString(16).toUpperCase()}` : code;
  return `原生进程异常退出（退出码 ${status}）`;
}

/** 按本机硬件返回匹配的 CPU 推理通道数，未达门槛时固定单通道。 */
function cpu_workers() {
  const cores = os.availableParallelism();
  const ram = os.totalmem();
  return CPU_WORKER_TIERS.find((tier) => cores >= tier.cores && ram >= tier.ram)?.workers ?? 1;
}

/** 只校验本次命令需要的模型，缺失时不启动推理，也不触发设备降级。 */
function runtime_config(command, device) {
  const keys = MODEL_REQUIREMENTS[command];
  if (!keys) return undefined;
  for (const kind of keys) {
    if (!model_exists(ws.modelsDirectory, IMAGE_RESOURCES[kind])) {
      throw new Error(`Image model missing (${kind}); call prepare_models first`);
    }
  }
  const fallback = device === "auto" ? webgpu_fallback : undefined;
  return {
    device: fallback ? "cpu" : device,
    fallback,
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
  device; // 首个触发推理的命令绑定的设备策略，纯排版/预览命令保持未绑定。
  release; // 正常退出后归还租约，降级时收到通知就提前归还。
  failure; // 保留子进程和管道的原始错误。
  webgpu_exit = false; // 只在命令未收到回执就断流时记录，最终以进程退出状态为准。

  /** 隔离宿主 Python 配置，禁写技能目录，管道固定使用 UTF-8。 */
  constructor() {
    const script = fileURLToPath(new URL("./helper.py", import.meta.url));
    this.child = spawn(python(), ["-I", "-B", "-X", "utf8", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.closed = new Promise((resolve) => {
      this.child.once("close", (code, signal) => resolve({ code, signal }));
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
    let probing = false; // 探测在首个视觉模型请求时才开始，之前的解码都在 CPU 上。
    this.child.stdin.write(`${JSON.stringify({ command, args, runtime })}\n`);
    for (;;) {
      const { value, done } = await this.lines.next();
      if (done) {
        // 图片进程可能跨命令持有租约，只有自动选卡的推理命令允许重试。
        this.webgpu_exit = runtime?.device === "auto" && (probing || !!this.release);
        throw this.failure ?? new Error(`Python helper exited during ${command}; see stderr.`);
      }
      const msg = JSON.parse(value);
      if ("result" in msg) return msg.result;
      if ("error" in msg) throw new Error(msg.error);
      if (msg.event === "log") {
        console.log(msg.text);
      } else if (msg.event === "probe_gpu") {
        probing = msg.active;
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
    const { code, signal } = await this.closed;
    clearTimeout(timer);
    if (shutdown_failure) throw shutdown_failure;
    await this.release_gpu();
    if (failed && !this.webgpu_exit) return; // 保留业务异常、取消或管道错误。
    if (this.failure) throw this.failure;
    if (code === 0) return;
    if (!this.webgpu_exit) throw new Error(`Python helper exited with ${signal ?? code}`);

    // 队列放行前记住降级原因，已排队的自动请求才能跳过故障设备。
    webgpu_fallback = exit_reason(code, signal);
    console.log(`WebGPU 不可用，已切换至 CPU（${webgpu_fallback}）`);
    throw new WebGpuExit(webgpu_fallback);
  }
}

let tail = Promise.resolve(); // 串行化全部图片作业命令的队尾 Promise。
let active_session; // 跨图片命令复用的 Python 进程。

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

/** 重跑整个暂存操作，让调用方先丢弃崩溃进程留下的文件。 */
export async function run_with_webgpu_fallback(action) {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof WebGpuExit)) throw error;
    return action();
  }
}

/** 图片作业按调用顺序串行；同设备策略下跨调用复用常驻 Python 推理进程。 */
export function pixels(command, args, device = "auto") {
  validate_device(device);
  const result = tail.then(async () => {
    if (shutdown_failure) throw shutdown_failure;
    const runtime = runtime_config(command, device);
    if (
      active_session &&
      (active_session.failure ||
        active_session.child.exitCode !== null ||
        active_session.child.signalCode !== null ||
        (runtime && active_session.device !== undefined && active_session.device !== device))
    ) {
      await close_active_session();
    }
    active_session ??= new Helper();
    if (runtime) active_session.device = device; // 仅推理命令绑定设备策略，避免无推理命令触发重启。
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
