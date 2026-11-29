import path from "node:path";
import lockfile from "proper-lockfile";
import { download_with_aria2, resolve_aria2_executable } from "../../../native/aria2-download";
import { default_native_fs as fs } from "../../../native/native-fs";
import type { InferenceConfiguration } from "./runtime";

/**
 * 缺失时从主分支下载模型文件。
 * 首个地址提供 SHA-256，其余地址是相同内容的镜像。
 */
export type InferenceModel = Readonly<{
  file: string;
  urls: readonly string[];
}>;

const LOCK_RETRY = Object.freeze({ retries: 1e6, minTimeout: 500, maxTimeout: 5000 }); // 等待其它进程完成同一资源。
const METADATA_TIMEOUT_MS = 15_000; // 缺失模型读取远端哈希的单次时限。
const SHA256 = /^[a-f\d]{64}$/iu; // ModelScope `X-Linked-Etag` 的内容格式。

/** 同一准备锁保护整批模型和 aria2 速度记录，中断保留单文件续传材料。 */
export async function prepare_model_files(
  configuration: InferenceConfiguration,
  models: readonly InferenceModel[],
): Promise<void> {
  const { modelsDirectory: directory, cacheDirectory: cache } = configuration;
  const missing = models.filter((model) => !model_exists(directory, model));
  if (missing.length === 0) return;
  const aria2_executable = resolve_aria2_executable(configuration.runtimeDirectory);
  await fs.make_dir_async(cache);
  console.log("模型准备：等待准备锁");
  const release = await lockfile.lock(path.join(cache, "prepare"), {
    realpath: false,
    retries: LOCK_RETRY,
  });
  try {
    for (const model of missing) {
      if (!model_exists(directory, model)) console.log(`模型准备：下载 ${model.file}`);
      await download_model(directory, configuration.aria2ServerStatPath, aria2_executable, model);
    }
  } finally {
    await release();
  }
}

/** 目标文件只由校验成功的临时文件原子发布，存在即可沿用。 */
export function model_exists(directory: string, model: InferenceModel): boolean {
  return fs.exists(path.join(directory, model.file));
}

/**
 * 在整批准备锁内下载并发布单个模型，开始前重新检查目标文件。
 * 仅缺失文件读取主分支哈希；临时文件按哈希命名，中断后可续传同一远端版本。
 */
async function download_model(
  directory: string,
  stats: string,
  aria2_executable: string,
  model: InferenceModel,
): Promise<void> {
  const target = path.join(directory, model.file);
  await fs.make_dir_async(path.dirname(target));
  if (model_exists(directory, model)) return;
  const sha256 = await read_remote_sha256(model);
  const temporary = `${target}.${sha256.slice(0, 16)}.part`;
  await download_with_aria2({
    target_path: target,
    temporary_path: temporary,
    urls: model.urls,
    sha256,
    server_stat_path: stats,
    executable_path: aria2_executable,
    on_output: (stream, chunk) =>
      (stream === "stdout" ? process.stdout : process.stderr).write(chunk),
  });
}

/** 首个镜像提供本次缺失文件的 SHA-256，已有文件不会访问远端。 */
async function read_remote_sha256(model: InferenceModel): Promise<string> {
  const url = model.urls[0]!;
  const response = await fetch(url, {
    method: "HEAD",
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Could not read model metadata (${response.status}): ${url}`);
  const sha256 = response.headers.get("x-linked-etag") ?? "";
  if (!SHA256.test(sha256)) throw new Error(`Model source did not provide SHA-256: ${url}`);
  return sha256.toLowerCase();
}
