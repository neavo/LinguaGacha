import path from "node:path";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
const METADATA_TIMEOUT_MS = 15_000;
const SHA256 = /^[a-f0-9]{64}$/iu;
const CHECKSUM_FAILED = 32;
const MIRROR_PROBE_BYTES = 256 * 1024;
const MIRROR_PROBE_TIMEOUT_MS = 5000;
function model_exists(directory, model) {
  return existsSync(path.join(directory, model.file));
}
/**
 * 两个技能共用下载目录和断点文件。变更模型租约、断点命名、校验重试或发布顺序时，
 * 须同步修改 `image/scripts/models.mjs`，确保另一技能能接续未完成的下载。
 */
export async function prepare_models() {
  const models = Object.values(MEDIA_MODELS);
  const directory = ws.modelsDirectory;
  // 完整缓存直接复用，等待租约期间其它工程也可能完成下载。
  const missing = models.filter((model) => !model_exists(directory, model));
  if (!missing.length) return;
  const release = await ws.acquireResource("models");
  try {
    for (const model of missing) {
      if (model_exists(directory, model)) continue;
      console.log("模型准备：下载 " + model.file);
      await download(model, path.join(directory, model.file));
    }
  } finally {
    await release();
  }
}
/** 断点按远端版本区分，通过摘要校验后才发布目标文件。 */
async function download(model, target) {
  const sha256 = await read_remote_sha256(model);
  const part = target + "." + sha256.slice(0, 16) + ".part";
  await mkdir(path.dirname(target), { recursive: true });
  const urls = await order_mirror_urls(model.urls);
  let failure;
  for (const url of urls) {
    let resumed = existsSync(part);
    for (;;) {
      const code = await run_aria2(url, part, sha256);
      if (code === 0) {
        await rename(part, target);
        return;
      }
      failure = new Error("Download failed (aria2 " + code + "): " + url);
      if (code !== CHECKSUM_FAILED) break;
      await rm(part, { force: true });
      await rm(part + ".aria2", { force: true });
      // 混入坏数据的旧断点允许同一镜像从零重试一次。
      if (!resumed) break;
      resumed = false;
    }
  }
  throw failure;
}
/** aria2 退出后再处理断点，退出码区分网络失败与摘要不符。 */
function run_aria2(url, part, sha256) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "aria2c",
      [
        "--no-conf",
        "--continue=true",
        "--auto-file-renaming=false",
        "--allow-overwrite=true",
        "--file-allocation=none",
        "--split=4",
        "--max-connection-per-server=4",
        "--min-split-size=4M",
        "--connect-timeout=5",
        "--timeout=15",
        "--lowest-speed-limit=32K",
        "--max-tries=2",
        "--retry-wait=1",
        "--dir=" + path.dirname(part),
        "--out=" + path.basename(part),
        "--checksum=sha-256=" + sha256,
        "--",
        url,
      ],
      { stdio: ["ignore", "inherit", "inherit"], windowsHide: true },
    );
    child.once("error", reject);
    child.once("close", resolve);
  });
}
/** 各镜像用同一次有界 GET 测量首段读取耗时，探测失败时由 aria2 按原序尝试。 */
async function order_mirror_urls(urls) {
  if (urls.length === 1) return urls;
  const race = new AbortController();
  const probe_signal = AbortSignal.any([race.signal, AbortSignal.timeout(MIRROR_PROBE_TIMEOUT_MS)]);
  const winner = await Promise.any(urls.map((url) => probe_mirror(url, probe_signal)))
    .catch(() => undefined) // 探针只决定顺序，下载错误由 aria2 报告。
    .finally(() => race.abort());
  return winner === undefined ? urls : [winner, ...urls.filter((url) => url !== winner)];
}

/** 镜像可能忽略 Range，读满首段后立即取消，避免探针继续下载整包。 */
async function probe_mirror(url, signal) {
  const response = await fetch(url, {
    cache: "no-store",
    headers: { Range: `bytes=0-${MIRROR_PROBE_BYTES - 1}` },
    signal,
  });
  if (!response.ok || response.body === null) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Mirror probe returned no usable response: ${response.status}`);
  }

  const reader = response.body.getReader();
  try {
    let received = 0;
    while (received < MIRROR_PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    if (received === 0) throw new Error("Mirror probe returned an empty body.");
    return url;
  } finally {
    // 取消可能与流关闭或信号中止竞争，无需等待取消完成才选出胜者。
    void reader.cancel().catch(() => undefined);
  }
}

/** 首个镜像提供本次缺失文件的 SHA-256，已有文件不会访问远端。 */
async function read_remote_sha256(model) {
  const url = model.urls[0];
  const response = await fetch(url, {
    method: "HEAD",
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Could not read model metadata (${response.status}): ${url}`);
  const sha256 = response.headers.get("x-linked-etag") ?? "";
  if (!SHA256.test(sha256)) throw new Error(`Model source did not provide SHA-256: ${url}`);
  return sha256.toLowerCase();
}

// 两个技能复用同一份 Manga OCR 检测与识别权重。切换模型时，同步更新 `image/scripts/models.mjs` 的镜像和缓存路径。
const MANGA_URLS = [
  "https://modelscope.cn/models/neavo7/PP-OCRv6-Manga/resolve/master",
  "https://huggingface.co/neavo/PP-OCRv6-Manga/resolve/main",
];
const manga_mirrors = (file) => MANGA_URLS.map((base) => `${base}/${file}`);

const W8A32 = "SenseVoiceSmall-ONNX-WebGPU-W8A32";
const W8A32_URLS = [
  `https://modelscope.cn/models/neavo7/${W8A32}/resolve/master`,
  `https://huggingface.co/neavo/${W8A32}/resolve/main`,
];
const FSMN_URLS = [
  "https://modelscope.cn/models/neavo7/FSMN-VAD-ONNX/resolve/master",
  "https://huggingface.co/neavo/FSMN-VAD-ONNX/resolve/main",
];
const mirrors = (bases, file) => bases.map((base) => `${base}/${file}`);

/**
 * 模型清单。已有文件保持不变，缺失时从远端主分支取得当前权重。
 * SenseVoiceSmall 来自阿里巴巴 FunASR，许可要求注明来源与作者并保留模型名。
 * FSMN-Monophone VAD 来自 Alibaba / FunASR，模型许可为 Apache-2.0。
 */
export const MEDIA_MODELS = Object.freeze({
  vad: {
    file: "fsmn_vad/model_quant.onnx",
    urls: mirrors(FSMN_URLS, "model_quant.onnx"),
  },
  vad_mvn: {
    file: "fsmn_vad/am.mvn",
    urls: mirrors(FSMN_URLS, "am.mvn"),
  },
  // CPU 使用官方动态 INT8 导出，镜像与官方源内容一致。
  asr_cpu: {
    file: "sensevoice/model_quant.onnx",
    urls: [
      "https://modelscope.cn/models/neavo7/SenseVoiceSmall-ONNX-CPU-INT8/resolve/master/model_quant.onnx",
      "https://huggingface.co/neavo/SenseVoiceSmall-ONNX-CPU-INT8/resolve/main/model_quant.onnx",
    ],
  },
  // GPU 使用官方权重导出的 W8A32，与 CPU 权重共用词表与前处理。
  asr_gpu: {
    file: "sensevoice/model.w8a32.onnx",
    urls: mirrors(W8A32_URLS, "model.w8a32.onnx"),
  },
  tokens: {
    file: "sensevoice/tokens.txt",
    urls: mirrors(W8A32_URLS, "tokens.txt"),
  },
  asr_mvn: {
    file: "sensevoice/am.mvn",
    urls: mirrors(W8A32_URLS, "am.mvn"), // 官方 iic/SenseVoiceSmall 同一文件的自有镜像。
  },
  detection: {
    file: "pp_ocrv6_manga/det/manga_det.onnx",
    urls: manga_mirrors("det/manga_det.onnx"),
  },
  recognition: {
    file: "pp_ocrv6_manga/rec/manga_rec.onnx",
    urls: manga_mirrors("rec/manga_rec.onnx"),
  },
});

/** 按目标文件是否存在列出模型缺口。 */
export function missing_models() {
  const { modelsDirectory } = ws;
  return Object.values(MEDIA_MODELS)
    .filter((model) => !model_exists(modelsDirectory, model))
    .map((model) => model.file);
}

/**
 * 计算前只检查本次实际消费的模型。缺失的 GPU 模型否则会表现为设备失败，误导调用者换设备。
 */
export function require_models(keys) {
  const { modelsDirectory } = ws;
  const absent = keys
    .map((key) => MEDIA_MODELS[key])
    .filter((model) => !model_exists(modelsDirectory, model))
    .map((model) => model.file);
  if (absent.length)
    throw new Error(
      `Media models are missing (${absent.join(", ")}); call prepare_models() first.`,
    );
}
