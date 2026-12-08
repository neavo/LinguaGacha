import path from "node:path";
import { existsSync } from "node:fs";
import { download } from "@lg/utils/downloader";
const METADATA_TIMEOUT_MS = 15_000; // 远端 HEAD 摘要读取超时。
const SHA256 = /^[a-f0-9]{64}$/iu; // ModelScope / HuggingFace x-linked-etag 摘要格式。

/** 检查目标模型文件是否已落盘。 */
function model_exists(directory, model) {
  return existsSync(path.join(directory, model.file));
}
/**
 * 两个技能共用下载目录和断点文件。变更模型租约或断点命名时，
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
      await download_model(model, path.join(directory, model.file));
    }
  } finally {
    await release();
  }
}
/** 断点按远端版本区分，通过摘要校验后才发布目标文件。 */
async function download_model(model, target) {
  const sha256 = await read_remote_sha256(model);
  await download({
    target_path: target,
    temporary_name: path.basename(target) + "." + sha256.slice(0, 16) + ".part",
    urls: model.urls,
    sha256,
  });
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

const COHERE_REPO = "Cohere-Transcribe-2.0-Nano-ONNX"; // 远端模型仓库名。
const COHERE_DIR = "cohere_transcribe_2_0_nano_onnx"; // 本地共享模型目录名。
const COHERE_URLS = [
  `https://modelscope.cn/models/neavo7/${COHERE_REPO}/resolve/master`,
  `https://huggingface.co/neavo/${COHERE_REPO}/resolve/main`,
]; // 主备镜像根地址，首个镜像同时提供 SHA-256 摘要。
const FSMN_URLS = [
  "https://modelscope.cn/models/neavo7/FSMN-VAD-ONNX/resolve/master",
  "https://huggingface.co/neavo/FSMN-VAD-ONNX/resolve/main",
];
const mirrors = (bases, file) => bases.map((base) => `${base}/${file}`);

/**
 * 模型清单。已有文件保持不变，缺失时从远端主分支取得当前权重。
 * Cohere Transcribe 2.0 Nano 来自 Cohere / Cohere Labs，模型许可为 Apache-2.0。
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
  // ASR 纯 CPU 单套权重：`encoder.cpu.onnx` 通过 ONNX external_data 引用同目录 `encoder.bin`。
  asr_encoder_weights: {
    file: `${COHERE_DIR}/encoder.bin`,
    urls: mirrors(COHERE_URLS, "encoder.bin"),
  },
  asr_encoder: {
    file: `${COHERE_DIR}/encoder.cpu.onnx`,
    urls: mirrors(COHERE_URLS, "encoder.cpu.onnx"),
  },
  asr_decoder: {
    file: `${COHERE_DIR}/decoder.onnx`,
    urls: mirrors(COHERE_URLS, "decoder.onnx"),
  },
  asr_tokenizer: {
    file: `${COHERE_DIR}/tokenizer.json`,
    urls: mirrors(COHERE_URLS, "tokenizer.json"),
  },
  asr_alignment_tokenizer: {
    file: `${COHERE_DIR}/alignment_tokenizer/tokenizer.json`,
    urls: mirrors(COHERE_URLS, "alignment_tokenizer/tokenizer.json"),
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
