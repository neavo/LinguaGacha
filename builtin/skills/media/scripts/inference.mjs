import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { npm } from "@lg/npm";
import { uv } from "@lg/uv";
import { encode_frame, FrameReader } from "./channel.mjs";
import { ffmpeg, ffmpeg_path } from "./ffmpeg.mjs";
import { MEDIA_MODELS, require_models } from "./models.mjs";
import { ASR_LANGUAGES, speech_result } from "./speech.mjs";

const ORT_PACKAGE = "onnxruntime-node";
const SURROUND_CENTER = /\b[57]\.1\b/u; // 5.1、7.1 音轨只取中置声道，实测错误明显少于常规下混。

// 两个技能从同一用户环境解析 ORT 和 Python。安装根或解释器布局变更时，须同步修改 `image/scripts/inference.mjs`。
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
 * 图片与媒体共用宿主 GPU 租约。关闭超时或会话释放失败时，须保留租约直到宿主回收进程树。
 * 调整收尾时限、租约归还或 `DeviceFailure` 的回退条件时，须同步修改 `image/scripts/inference.mjs`。
 */
const CLOSE_TIMEOUT_MS = 30_000;

/** GPU 通道执行失败。调用者在安全收尾后决定是否改用 CPU。 */
export class DeviceFailure extends Error {
  name = "DeviceFailure";
}

/** 按通道关联并发请求，在作业结束时等待所有 Worker 退出。 */
class Engine {
  vision = 0; // CPU 降级模式下两个视觉通道轮流接收检测请求。
  workers = new Map(); // 通道名 -> { worker, exited }，按需创建并在关闭时统一回收。
  pending = new Map(); // 请求编号 -> { lane, resolve, reject }，用于关联异步应答。
  asr_idle; // 空闲的 ASR Worker 通道，先完成先接下一批。
  asr_waiters = []; // 所有 ASR Worker 均繁忙时的等待队列。
  next = 0; // 请求编号，只用于关联应答。
  failure; // 首个致命错误，之后的请求直接拒绝。
  closing; // 单次关闭 Promise，避免重复发送 close。
  shutdown_error; // 关闭期间 Worker 报出的错误。

  /** 保存独立执行配置，首次请求才创建 Worker。 */
  constructor(config) {
    this.config = config;
    this.asr_idle = Array.from({ length: config.asr_workers ?? 1 }, (_, i) => `asr${i}`);
  }

  /** 与全片 VAD 并行预热全部 ASR Worker，隐藏编码器加载耗时。 */
  warmup_asr() {
    for (const lane of this.asr_idle) this.worker(lane).postMessage({ type: "warmup" });
  }

  /** 取得一个空闲 ASR 通道，全部繁忙时排队等待。 */
  acquire_asr_lane() {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new Error("Inference client is closing."));
    const lane = this.asr_idle.pop();
    if (lane) return Promise.resolve(lane);
    return new Promise((resolve, reject) => {
      this.asr_waiters.push({ resolve, reject });
    });
  }

  /** 归还空闲 ASR 通道，有排队请求时立即交接。 */
  release_asr_lane(lane) {
    if (this.failure || this.closing) return;
    const waiter = this.asr_waiters.shift();
    if (waiter) waiter.resolve(lane);
    else this.asr_idle.push(lane);
  }

  /** 通道的 Worker 按需创建。非关闭期间的退出或错误都使整个引擎失败。 */
  worker(lane) {
    let current = this.workers.get(lane);
    if (!current) {
      const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
        workerData: this.config,
      });
      const exited = new Promise((resolve) => worker.once("exit", resolve));
      worker.on("message", (reply) => this.settle(reply));
      worker.on("error", (error) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (this.closing) this.shutdown_error ??= failure;
        this.fail(this.attribute(lane, failure));
      });
      void exited.then((code) => {
        if (
          !this.closing ||
          code !== 0 ||
          [...this.pending.values()].some((request) => request.lane === lane)
        )
          this.fail(this.attribute(lane, new Error(`Inference worker exited (${code}).`)));
      });
      current = { worker, exited };
      this.workers.set(lane, current);
    }
    return current.worker;
  }

  /** 载荷所在的 ArrayBuffer 转移给 Worker，调用者之后不能再使用它。 */
  async request(header, payload) {
    const { kind } = header;
    const pooled = kind === "asr" || kind === "align"; // ASR 与对齐共用 CPU 编码器 Worker 池。
    if (!pooled && !Object.hasOwn(this.config.models, kind))
      throw new Error("Unexpected media task");
    const lane = pooled
      ? await this.acquire_asr_lane()
      : kind === "recognition"
        ? "rec"
        : this.config.models[kind].device === "webgpu"
          ? "gpu"
          : kind === "detection"
            ? `vision${this.vision++ % 2}`
            : "vad";

    if (this.failure) throw this.failure;
    if (this.closing) throw new Error("Inference client is closing.");
    const id = this.next++;
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { lane, resolve, reject });
        const message = {
          type: "infer",
          id,
          kind,
          header,
          payload: payload.buffer,
        };
        try {
          this.worker(lane).postMessage(message, [payload.buffer]);
        } catch (error) {
          this.fail(
            this.attribute(lane, error instanceof Error ? error : new Error(String(error))),
          );
        }
      });
    } finally {
      if (pooled) this.release_asr_lane(lane);
    }
  }

  /** 关闭只发生一次：请求释放会话，等待线程自然退出。 */
  close() {
    this.closing ??= (async () => {
      const close = { type: "close" };
      for (const { worker } of this.workers.values()) worker.postMessage(close); // 已退出的 Worker 忽略消息。
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), CLOSE_TIMEOUT_MS);
      });
      const outcome = await Promise.race([
        Promise.all([...this.workers.values()].map(({ exited }) => exited)),
        timeout,
      ]);
      clearTimeout(timer);
      if (outcome === "timeout") {
        throw new Error(
          `Inference worker did not exit within ${CLOSE_TIMEOUT_MS / 1000}s; the host must end this run.`,
        );
      }
      if (this.shutdown_error) throw this.shutdown_error;
      if (!this.failure && outcome.some((code) => code !== 0))
        throw new Error(`Inference workers failed to close: ${outcome}`);
    })();
    return this.closing;
  }

  /** 应答按编号交还等待者。GPU 通道的失败应答同时使引擎失败。 */
  settle(reply) {
    const pending = this.pending.get(reply.id);
    if (!pending) return this.fail(new Error(`Unknown inference worker reply: ${reply.id}`));
    this.pending.delete(reply.id);
    if ("error" in reply) {
      const error = this.attribute(pending.lane, new Error(reply.error));
      pending.reject(error);
      if (error instanceof DeviceFailure) this.fail(error);
    } else pending.resolve(reply);
  }

  /** 只把 GPU 通道错误标记为设备失败，CPU 错误保持原样。 */
  attribute(lane, error) {
    if (lane !== "gpu") return error;
    return new DeviceFailure(error.message, { cause: error });
  }

  /** 记录首个失败，拒绝全部在途请求并开始关闭。 */
  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.asr_waiters) waiter.reject(error);
    this.asr_waiters.length = 0;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    // 调用方在关闭引擎时收到收尾结果，这里只避免未处理的拒绝。
    this.close().catch(() => undefined);
  }
}

let gpu_pending = Promise.resolve(); // 本技能的 GPU 作业共用队尾，覆盖原生资源收尾。
let shutdown_failure; // 无法确认资源已退出时，本次脚本停止创建推理资源。

/** CPU 可并行，GPU 操作在前一操作完成收尾后才启动。 */
function run_inference_operation(device, action) {
  const run = async () => {
    if (shutdown_failure) throw shutdown_failure;
    return await action();
  };
  if (device === "cpu") return run();
  const result = gpu_pending.then(async () => {
    if (shutdown_failure) throw shutdown_failure;
    const release = await ws.acquireResource("gpu");
    try {
      return await run();
    } finally {
      // 回收未确认时继续占用，直至宿主结束整棵脚本进程树。
      if (!shutdown_failure) await release();
    }
  });
  gpu_pending = result.catch(() => undefined); // 调用者接收错误，队尾只记录收尾顺序。
  return result;
}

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
async function helper(command, job, engine) {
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
        if (!engine)
          throw new Error(`Unexpected inference helper request: ${JSON.stringify(header)}`);
        const operation = engine
          .request(header, payload)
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

/** 按核心数与可用内存选择 2 档 CPU ASR 并发配置，兼顾并行画面检测余量。 */
function asr_profile() {
  const cores = Math.max(1, os.availableParallelism());
  const free_gib = os.freemem() / 1024 ** 3;
  // 统一 2 Worker（约 1.8 GB）与 batch=4，高核充裕内存升至每 Worker 4 线程。
  return { workers: 2, threads: cores > 4 && free_gib >= 4 ? 4 : 2, batch: 4 };
}

// 多 Worker 并行时关闭线程自旋以防互相空转抢核，并将非规格化浮点置零。
const CPU_SESSION_EXTRA = Object.freeze({
  session: {
    intra_op: { allow_spinning: "0" },
    set_denormal_as_zero: "1",
  },
});

/** 模型路径只取宿主绑定的共享目录。 */
const model_file = (model) => path.join(ws.modelsDirectory, model.file);
/** 每次调用独占引擎。调用者在安全收尾后决定是否重跑。 */
async function operate(action, { device, asr }) {
  return run_inference_operation(device, async () => {
    const engine = new Engine(worker_config(device === "gpu" ? "webgpu" : "cpu", asr));
    try {
      return await action(engine);
    } finally {
      await close_inference(engine);
    }
  });
}

/** 配置与路径在父进程解析，执行核心不访问共享环境绑定。 */
function worker_config(device, asr) {
  const model = (key, ep, threads = 4, extra) => ({
    file: model_file(MEDIA_MODELS[key]),
    device: ep,
    threads,
    ...(extra ? { extra } : {}),
  });
  const asr_threads = asr?.threads ?? 1;
  return {
    ort: ort_entry(),
    asr_workers: asr?.workers ?? 1,
    asr_tokenizer: model_file(MEDIA_MODELS.asr_tokenizer),
    asr_alignment_tokenizer: model_file(MEDIA_MODELS.asr_alignment_tokenizer),
    models: {
      vad: model("vad", "cpu", 1),
      asr_encoder: model("asr_encoder", "cpu", asr_threads, CPU_SESSION_EXTRA),
      asr_decoder: model("asr_decoder", "cpu", asr_threads, CPU_SESSION_EXTRA),
      detection: model("detection", device),
      // 画面识别按需触发且输入宽动态变化，固定卸载到 CPU 1×2 通道，避免插队阻塞 GPU 检测。
      recognition: model("recognition", "cpu", 2, CPU_SESSION_EXTRA),
    },
  };
}

/** 先校验调用方选择的设备，再准备计算资源。 */
function validate_device(device) {
  if (device !== "cpu" && device !== "gpu") throw new Error("Media device must be cpu or gpu.");
}

/**
 * 一次解码完成人声检测与本地识别，返回整片秒数的人声区间与句级条目。
 * 对白识别固定在纯 CPU 多核池执行，不占用 GPU 租约，使视频对白与画面 OCR 可真正并行。
 * 语言取工程原文语言，必须在 `ASR_LANGUAGES` 中。
 */
export async function listen(source, { track, language, device, stream, duration }) {
  validate_device(device);
  require_models([
    "vad",
    "vad_mvn",
    "asr_encoder_weights",
    "asr_encoder",
    "asr_decoder",
    "asr_tokenizer",
    "asr_alignment_tokenizer",
  ]);
  const profile = asr_profile();
  return operate(
    async (engine) => {
      engine.warmup_asr();
      const { spans, windows } = await helper(
        "speech",
        {
          ffmpeg: ffmpeg_path(),
          source,
          track,
          center: SURROUND_CENTER.test(stream),
          language: ASR_LANGUAGES[language],
          vad_mvn: model_file(MEDIA_MODELS.vad_mvn),
          batch: profile.batch,
          concurrency: profile.workers,
        },
        engine,
      );
      return speech_result(spans, windows, duration);
    },
    { device: "cpu", asr: profile },
  );
}

/** 按区间解码 16 kHz 单声道 float32 PCM，与 `recognize.request` 裁片零点及中置声道策略一致。 */
async function decode_pcm(source, { start, duration, track, center }) {
  const chunks = [];
  const args = [
    "-v",
    "error",
    "-ss",
    String(start),
    "-t",
    String(duration),
    "-i",
    source,
    "-map",
    `0:a:${track}`,
    ...(center ? ["-af", "pan=mono|c0=FC"] : []),
    "-ac",
    "1",
    "-ar",
    "16000",
    "-f",
    "s16le",
    "pipe:1",
  ];
  await ffmpeg(args, {
    consume: async (stdout) => {
      for await (const chunk of stdout) chunks.push(chunk);
    },
  });
  const raw = Buffer.concat(chunks);
  if (raw.length % 2 !== 0) throw new Error("PCM 采样不完整");
  const count = raw.length / 2;
  const pcm = new Float32Array(count);
  for (let i = 0; i < count; i++) pcm[i] = raw.readInt16LE(i * 2) / 32768; // s16le 归一化到 [-1, 1]。
  return pcm;
}

/**
 * 复用本地 Cohere 编码器对多个区间的外部对白执行 80ms CTC 带状走廊对齐。
 * 纯 CPU 执行且不拉起 Python 辅助进程，返回与 `ranges` 一一对应的相对时间对白数组。
 */
export async function align(source, { track, stream = "", ranges }) {
  const active = ranges.filter((range) => range.rows.length > 0); // 仅含候选对白的区间需要解码与推理。
  if (!active.length) return ranges.map(() => []);
  require_models([
    "asr_encoder_weights",
    "asr_encoder",
    "asr_tokenizer",
    "asr_alignment_tokenizer",
  ]);
  const base = asr_profile();
  const profile = { ...base, workers: Math.min(base.workers, active.length) }; // 区间少于上限时按实际区间数起 Worker。
  const center = SURROUND_CENTER.test(stream);
  return operate(
    async (engine) => {
      const aligned = Array.from({ length: ranges.length }, () => []);
      let cursor = 0;
      // 按 Worker 并发度消费区间，避免批量补查同时起过多 FFmpeg 进程与缓存整批 PCM。
      const consume = async () => {
        while (cursor < ranges.length) {
          const index = cursor++;
          const range = ranges[index];
          if (!range.rows.length) continue;
          const duration = range.end - range.start;
          const pcm = await decode_pcm(source, { start: range.start, duration, track, center });
          if (!pcm.length) {
            aligned[index] = range.rows;
            continue;
          }
          const reply = await engine.request(
            {
              kind: "align",
              dtype: "float32",
              shape: [pcm.length],
              rows: range.rows,
              duration,
            },
            pcm,
          );
          aligned[index] = reply.header.rows;
        }
      };
      await Promise.all(Array.from({ length: profile.workers }, consume));
      return aligned;
    },
    { device: "cpu", asr: profile },
  );
}

/**
 * 以 1 fps 检测、识别整片画面文字，按位置和内容分段，代表裁图写入 `out/<id>.jpg`。
 * `out` 每次重建，由调用者在成功后发布。
 */
export async function scan(source, { out, device, info }) {
  validate_device(device);
  require_models(["detection", "recognition"]);
  const video = info.video;
  if (!video) throw new Error("Audio-only media has no picture.");
  return operate(
    async (engine) => {
      await rm(out, { recursive: true, force: true }); // 重跑不能混入上一轮的裁图。
      const regions = await helper(
        "scan",
        { ffmpeg: ffmpeg_path(), source, ...video, out },
        engine,
      );
      // 区间终点是末次检测加 1 秒，片尾不足一秒的部分截到时长。
      return regions.map((region) => ({ ...region, end: Math.min(region.end, info.duration) }));
    },
    { device },
  );
}

/** 在原文件上以 4 fps 检查小窗口内同一内容的边界，无法确定的边界为 null。 */
export async function refine(source, { rows, device, video, duration }) {
  validate_device(device);
  require_models(["detection", "recognition"]);
  if (!video) throw new Error("Audio-only media has no picture.");
  // 调用者可传带原文等字段的记录，Python 只接收校准使用的字段。
  const targets = rows.map(({ row, start, end, box }) => ({ row, start, end, box }));
  return operate(
    async (engine) =>
      await helper(
        "refine",
        { ffmpeg: ffmpeg_path(), source, ...video, duration, rows: targets },
        engine,
      ),
    { device },
  );
}

/** 把裁图拼成不超过 1280×1280 的图集写入 `out`，返回 `[{ file, ids }]`。 */
export async function sheets(entries, out) {
  return helper("sheet", { entries: [...entries], out });
}
