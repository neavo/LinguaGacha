import path from "node:path";
import { existsSync } from "node:fs";
import { download } from "@lg/utils/downloader";

const METADATA_TIMEOUT_MS = 15_000; // 远端 HEAD 摘要读取超时。
const SHA256 = /^[a-f0-9]{64}$/iu; // ModelScope / HuggingFace x-linked-etag 摘要格式。

/** 检查目标模型文件是否已落盘。 */
export function model_exists(directory, model) {
  return existsSync(path.join(directory, model.file));
}

/**
 * 两个技能共用下载目录和断点文件。变更模型租约或断点命名时，
 * 须同步修改 `media/scripts/models.mjs`，确保另一技能能接续未完成的下载。
 */
export async function prepare_models() {
  const models = Object.values(IMAGE_RESOURCES);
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

// 两个技能复用同一份 Manga OCR 检测与识别权重。切换模型时，同步更新 `media/scripts/models.mjs` 的镜像和缓存路径。
const MANGA_URLS = [
  "https://modelscope.cn/models/neavo7/PP-OCRv6-Manga/resolve/master",
  "https://huggingface.co/neavo/PP-OCRv6-Manga/resolve/main",
];
const manga_mirrors = (file) => MANGA_URLS.map((base) => `${base}/${file}`); // 拼接 Manga OCR 主备镜像地址。

// 目标文件存在时沿用；缺失时从远端主分支取得当前版本。
export const IMAGE_RESOURCES = Object.freeze({
  detection: {
    file: "pp_ocrv6_manga/det/manga_det.onnx",
    urls: manga_mirrors("det/manga_det.onnx"),
  },
  recognition: {
    file: "pp_ocrv6_manga/rec/manga_rec.onnx",
    urls: manga_mirrors("rec/manga_rec.onnx"),
  },
  inpaint: {
    file: "lg_lama_onnx/model.onnx",
    urls: [
      "https://modelscope.cn/models/neavo7/LGLaMa-ONNX/resolve/master/model.onnx",
      "https://huggingface.co/neavo/LGLaMa-ONNX/resolve/main/model.onnx",
    ],
  },
  bubble: {
    file: "segmentationbubble_onnx_fp32/model.onnx",
    urls: [
      "https://modelscope.cn/models/neavo7/SegmentationBubble-ONNX-FP32/resolve/master/model.onnx",
      "https://huggingface.co/neavo/SegmentationBubble-ONNX-FP32/resolve/main/model.onnx",
    ],
  },
  text_mask: {
    file: "lg_text_mask_onnx/model.onnx",
    urls: [
      "https://modelscope.cn/models/neavo7/LGTextMask-ONNX/resolve/master/model.onnx",
      "https://huggingface.co/neavo/LGTextMask-ONNX/resolve/main/model.onnx",
    ],
  },
  dictionary: {
    file: "pp_ocrv6_manga/ppocrv6_dict.txt",
    urls: manga_mirrors("ppocrv6_dict.txt"),
  },
});

/** 检查当前缺失的图片推理权重标识。 */
export function missing_models() {
  const { modelsDirectory } = ws;
  return Object.keys(IMAGE_RESOURCES).filter(
    (kind) => !model_exists(modelsDirectory, IMAGE_RESOURCES[kind]),
  );
}
