import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { uv } from "@lg/uv";
import { remove } from "@lg/utils/fs";
import { ffmpeg_path } from "./ffmpeg.mjs";
import { MEDIA_MODELS, require_models } from "./models.mjs";
import { speech_result } from "./speech.mjs";

const SURROUND_CENTER = /\b[57]\.1\b/u; // 5.1、7.1 音轨只取中置声道，实测错误明显少于常规下混。
const DEVICE_PATTERN = /^(?:auto|cpu|gpu:(?:0|[1-9]\d*))$/u; // 与 Python 侧一致的设备参数格式。

/** 校验推理设备参数，只接受 `auto`、`cpu` 或 0 基非负整数 `gpu:<序号>`。 */
export function validate_device(device) {
  if (typeof device !== "string" || !DEVICE_PATTERN.test(device)) {
    throw new Error("device 只接受 auto、cpu 或 gpu:<非负整数>");
  }
}

// 两个技能从同一用户环境解析 Python。解释器布局变更时，须同步修改 `image/scripts/inference.mjs`。
/** 使用显式准备的共享解释器，计算期间不安装或同步依赖。 */
export function python() {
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
 * 调整探测信号、降级条件或租约收尾时，须同步修改 `image/scripts/inference.mjs`。
 */
const CLOSE_TIMEOUT_MS = 30_000; // 关闭 Python 推理进程的等待超时。
const MAX_SHORT_EXIT_CODE = 0xffff; // 短退出码保留十进制，便于与 Python 的退出码对照。

let gpu_pending = Promise.resolve(); // 本技能的 GPU 作业共用队尾，覆盖原生资源收尾。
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

const GIB = 1024 ** 3; // 整机 RAM 分档门槛的字节换算单位。
const ASR_THREADS = 4; // 单 ONNX 语音会话 CPU 线程甜点。
const ASR_BATCH = 4; // 同批时长相近语音段数，平衡解码吞吐与批内填充。
/**
 * 按逻辑核数与整机 RAM 选择 CPU 推理通道数（1/2/3 × 4 线程），
 * 避免逻辑核超订与低内存换页；变更分档门槛时，须同步修改 `image/scripts/inference.mjs`。
 */
const CPU_WORKER_TIERS = Object.freeze([
  { cores: 16, ram: 14 * GIB, workers: 3 }, // 高核大内存开 3 通道（12 线程）。
  { cores: 8, ram: 10 * GIB, workers: 2 }, // 主流中配开 2 通道（8 线程）。
]);

/** 按本机硬件返回匹配的 CPU 推理通道数，未达门槛时固定单通道。 */
function cpu_workers() {
  const cores = os.availableParallelism();
  const ram = os.totalmem();
  return CPU_WORKER_TIERS.find((tier) => cores >= tier.cores && ram >= tier.ram)?.workers ?? 1;
}

/** 对白识别与时间对齐共用的纯 CPU 会话并发配置。 */
function asr_profile() {
  return {
    workers: cpu_workers(),
    threads: Math.min(ASR_THREADS, os.availableParallelism()),
  };
}

/** 只传本次任务需要的模型。纯音频不传 GPU 配置。 */
function runtime_config(keys, profile) {
  require_models(keys);
  return {
    ...profile,
    models: Object.fromEntries(
      keys.map((key) => [key, path.join(ws.modelsDirectory, MEDIA_MODELS[key].file)]),
    ),
  };
}

/** Python 逐条处理命令，只有 WebGPU 会话需要在首个模型加载前等宿主授权。 */
class Helper {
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

  /** 同一进程没有并发命令，按行等待即可保证租约操作先于下一条消息完成。 */
  async run(command, args, runtime) {
    let probing = false; // 探测在首个主模型请求时才开始，之前的解码和轻量推理都在 CPU 上。
    this.child.stdin.write(`${JSON.stringify({ command, args, runtime })}\n`);
    for (;;) {
      const { value, done } = await this.lines.next();
      if (done) {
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

/** 画面、音频、图集各用独立短生命周期进程，阶段结束即由系统彻底回收模型内存与显存。 */
async function helper(command, args, runtime) {
  if (shutdown_failure) throw shutdown_failure;
  const session = new Helper();
  let failed = true;
  try {
    const result = await session.run(command, args, runtime);
    failed = false;
    return result;
  } finally {
    await session.close(failed);
  }
}

/** 自动选卡与手动指定显卡串行到进程退出；仅自动模式沿用原生崩溃降级原因并回退 CPU。 */
function run_vision_operation(device, action) {
  validate_device(device);
  const runtime = runtime_config(["detection", "recognition"], {
    device,
    workers: cpu_workers(),
    host_dir: path.dirname(process.execPath),
    ep_cache_dir: path.join(uv.directory, ".webgpu-ep"),
  });
  if (device === "cpu") return action(runtime);
  const result = gpu_pending.then(async () => {
    if (device !== "auto") return action(runtime); // 手动选卡失败直接报错，不读也不写自动降级状态。
    if (!webgpu_fallback) {
      try {
        return await action(runtime);
      } catch (error) {
        if (!(error instanceof WebGpuExit)) throw error;
      }
    }
    return action({ ...runtime, device: "cpu", fallback: webgpu_fallback });
  });
  gpu_pending = result.catch(() => undefined);
  return result;
}

/**
 * 一次解码完成人声检测与本地识别，返回整片秒数的人声区间与句级条目。
 * 对白识别固定在纯 CPU 多核池执行，不占用 GPU 租约。
 */
export async function listen(source, { track, language, stream, duration }) {
  const runtime = runtime_config(
    [
      "vad",
      "vad_mvn",
      "asr_encoder_weights",
      "asr_encoder",
      "asr_decoder",
      "asr_tokenizer",
      "asr_alignment_tokenizer",
    ],
    asr_profile(),
  );
  const { spans, windows } = await helper(
    "speech",
    {
      ffmpeg: ffmpeg_path(),
      source,
      track,
      center: SURROUND_CENTER.test(stream),
      language,
      batch: ASR_BATCH,
    },
    runtime,
  );
  return speech_result(spans, windows, duration);
}

/**
 * 复用本地 Cohere 编码器对多个区间的外部对白执行 80ms CTC 带状走廊对齐。
 * 纯 CPU 执行，返回与 `ranges` 一一对应的相对时间对白数组。
 */
export async function align(source, { track, stream = "", ranges }) {
  const active = ranges.filter((range) => range.rows.length > 0);
  if (!active.length) return ranges.map(() => []);
  const { workers, threads } = asr_profile();
  const runtime = runtime_config(
    ["asr_encoder_weights", "asr_encoder", "asr_tokenizer", "asr_alignment_tokenizer"],
    { workers: Math.min(workers, active.length), threads },
  );
  return helper(
    "align",
    {
      ffmpeg: ffmpeg_path(),
      source,
      track,
      center: SURROUND_CENTER.test(stream),
      ranges: ranges.map(({ start, end, rows }) => ({ start, end, rows })),
    },
    runtime,
  );
}

/**
 * 以 1 fps 检测、识别整片画面文字，按位置和内容分段，代表裁图写入 `out/<id>.jpg`。
 * `out` 每次重建，由调用者在成功后发布。
 */
export async function scan(source, { out, device = "auto", info }) {
  const video = info.video;
  if (!video) throw new Error("Audio-only media has no picture.");
  return run_vision_operation(device, async (runtime) => {
    await remove(out, { recursive: true, force: true }); // 重跑不能混入上一轮的裁图。
    const scanned = await helper("scan", { ffmpeg: ffmpeg_path(), source, ...video, out }, runtime);
    // 区间终点是末次检测加 1 秒，片尾不足一秒的部分截到时长。
    return {
      ...scanned,
      regions: scanned.regions.map((region) => ({
        ...region,
        end: Math.min(region.end, info.duration),
      })),
    };
  });
}

/** 在原文件上以 4 fps 检查小窗口内同一内容的边界，无法确定的边界为 null。 */
export async function refine(source, { rows, device = "auto", video, duration }) {
  if (!video) throw new Error("Audio-only media has no picture.");
  return run_vision_operation(device, async (runtime) =>
    helper("refine", { ffmpeg: ffmpeg_path(), source, ...video, duration, rows }, runtime),
  );
}

/** 把裁图拼成不超过 1280×1280 的图集写入 `out`，返回 `[{ file, ids }]`。 */
export async function sheets(entries, out) {
  return helper("sheet", { entries: [...entries], out });
}
