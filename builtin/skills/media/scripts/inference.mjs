import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { uv } from "@lg/uv";
import { ffmpeg_path } from "./ffmpeg.mjs";
import { MEDIA_MODELS, require_models } from "./models.mjs";
import { ASR_LANGUAGES, speech_result } from "./speech.mjs";

const SURROUND_CENTER = /\b[57]\.1\b/u; // 5.1、7.1 音轨只取中置声道，实测错误明显少于常规下混。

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
 * 图片与媒体共用宿主 GPU 租约。关闭超时或清理失败时，须保留租约直到宿主回收进程树。
 * 调整收尾时限或租约归还条件时，须同步修改 `image/scripts/inference.mjs`。
 */
const CLOSE_TIMEOUT_MS = 30_000;

let gpu_pending = Promise.resolve(); // 本技能的 GPU 作业共用队尾，覆盖原生资源收尾。
let shutdown_failure; // 无法确认资源已退出时，本次脚本停止创建推理资源。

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

  /** 隔离宿主 Python 配置，禁写技能目录，管道固定使用 UTF-8。 */
  constructor() {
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

/** 同一脚本内的自动选卡作业串行到进程退出，避免重复申请不可重入的租约。 */
function run_vision_operation(device, action) {
  const runtime = runtime_config(["detection", "recognition"], {
    device,
    workers: cpu_workers(),
    host_dir: path.dirname(process.execPath),
    ep_cache_dir: path.join(uv.directory, ".webgpu-ep"),
  });
  if (device === "cpu") return action(runtime);
  const result = gpu_pending.then(() => action(runtime));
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
      language: ASR_LANGUAGES[language],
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
    await rm(out, { recursive: true, force: true }); // 重跑不能混入上一轮的裁图。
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
