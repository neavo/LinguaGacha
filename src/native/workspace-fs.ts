import { createHash } from "node:crypto";
import path from "node:path";
import { acquire_file_lock } from "./file-lock";
import { default_native_fs as fs, type NativeRenameOptions } from "./native-fs";

// 只在最终发布时持锁，等待窗口覆盖 Windows 重命名的累计退避时间。
const PUBLISH_LOCK = { retries: 8, minTimeout: 25, maxTimeout: 1000 };

/** 新产物按目标互斥。锁只协调使用同一入口的脚本，外部程序仍可能在检查后写入。 */
export async function rename(
  source: string,
  destination: string,
  { overwrite = true }: Pick<NativeRenameOptions, "overwrite"> = {},
): Promise<void> {
  if (typeof overwrite !== "boolean") throw new TypeError("overwrite must be a boolean");
  if (overwrite) return fs.rename_async(source, destination);

  // 脚本可能在等待锁时切换工作目录，固定本次移动的两个路径。
  source = path.resolve(source);
  destination = path.resolve(destination);
  const parent = path.dirname(destination);
  await fs.make_dir_async(parent);
  const directory = await fs.real_path_async(parent);
  // 同一父目录的链接别名共享锁。固定长度的专用锁名避开用户的同名 .lock 文件。
  const name = path.basename(destination).normalize("NFC").toLowerCase();
  const key = createHash("sha256").update(name).digest("hex");
  const lock = path.join(directory, `.lg-publish-${key}`);
  const release = await acquire_file_lock(fs.to_native_path(lock), PUBLISH_LOCK);
  try {
    await fs.rename_async(source, destination, { overwrite: false });
  } catch (cause) {
    try {
      await release();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], "Publish and unlock failed.", { cause });
    }
    throw cause;
  }

  // 正式目标已可见，解锁故障只进工作区 stderr，不能让调用方重新生成产物。
  try {
    await release();
  } catch (error) {
    console.warn("Failed to release publish lock for", destination, error);
  }
}

/** 清理暂存材料时复用宿主的路径策略和重试规则。 */
export const remove = fs.remove_async.bind(fs);
