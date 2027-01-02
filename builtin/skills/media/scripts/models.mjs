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
      await download_model(model, path.join(directory, model.file));
    }
  } finally {
    await release();
  }
}

/** 断点按远端版本区分；取得 SHA-256 时校验通过后才发布目标文件。 */
async function download_model(model, target) {
  const sha256 = await read_remote_sha256(model);
  await download({
    target_path: target,
    ...(sha256 === undefined
      ? {}
      : { temporary_name: `${path.basename(target)}.${sha256.slice(0, 16)}.part`, sha256 }),
    urls: model.urls,
    on_mirror: (url) => console.log(`模型准备：下载 ${model.file}（${new URL(url).host}）`),
  });
}

/**
 * 手动处理重定向，保留 LFS 跳转响应中的 `x-linked-etag`。
 * 采用最先返回的有效摘要。可达镜像都没有摘要时允许下载普通文件。
 */
async function read_remote_sha256(model) {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]);
  let reachable = false;
  try {
    return await Promise.any(
      model.urls.map(async (url) => {
        const response = await fetch(url, { method: "HEAD", redirect: "manual", signal });
        if (response.status < 200 || response.status >= 400)
          throw new Error(`HTTP ${response.status}`);
        reachable = true;
        const etag = (response.headers.get("x-linked-etag") ?? "").replace(/^"|"$/gu, "");
        if (!SHA256.test(etag)) throw new Error("Missing SHA-256");
        return etag.toLowerCase();
      }),
    );
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error;
    if (reachable) return undefined;
    const failures = error.errors.map(
      (cause, index) =>
        `- ${model.urls[index]}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    throw new Error(`Could not read model metadata for ${model.file}:\n${failures.join("\n")}`, {
      cause: error,
    });
  } finally {
    stop.abort();
  }
}

const COHERE_REPO = "Cohere-Transcribe-2.0-Nano-ONNX"; // 远端模型仓库名。
const COHERE_DIR = "cohere_transcribe_2_0_nano_onnx"; // 本地共享模型目录名。
const COHERE_URLS = [
  `https://modelscope.cn/models/neavo7/${COHERE_REPO}/resolve/master`,
  `https://huggingface.co/neavo/${COHERE_REPO}/resolve/main`,
]; // 主备镜像根地址，并行读取 SHA-256 并由下载器自动择优。
const FSMN_URLS = [
  "https://modelscope.cn/models/neavo7/FSMN-VAD-ONNX/resolve/master",
  "https://huggingface.co/neavo/FSMN-VAD-ONNX/resolve/main",
]; // VAD 权重主备镜像根地址。
const LGOCR_REPO = "LGOCR-20270102"; // 远端 OCR 模型仓库名。
const LGOCR_DIR = "lg_ocr_20270102"; // 本地共享 OCR 模型目录名。
const LGOCR_URLS = [
  `https://modelscope.cn/models/neavo7/${LGOCR_REPO}/resolve/master`,
  `https://huggingface.co/neavo/${LGOCR_REPO}/resolve/main`,
]; // 视频画面文字检测与识别权重主备镜像根地址。
const mirrors = (bases, file) => bases.map((base) => `${base}/${file}`); // 将仓库相对路径拼为完整主备镜像地址列表。

/**
 * 模型清单。已有文件保持不变，缺失时从远端主分支取得当前权重。
 * Cohere Transcribe 2.0 Nano 来自 Cohere / Cohere Labs，模型许可为 Apache-2.0。
 * FSMN-Monophone VAD 来自 Alibaba / FunASR，模型许可为 Apache-2.0。
 * PP-OCRv6_small_det 来自 PaddlePaddle，LGOCR-20270102 基于 PP-OCRv6 架构训练，模型许可均为 Apache-2.0。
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
    file: `${LGOCR_DIR}/pp_ocrv6_small_det.onnx`,
    urls: mirrors(LGOCR_URLS, "det/pp_ocrv6_small_det.onnx"),
  },
  recognition: {
    file: `${LGOCR_DIR}/model_int8.onnx`,
    urls: mirrors(LGOCR_URLS, "onnx/model_int8.onnx"),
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
