import node_fs from "node:fs";
import { createRequire } from "node:module";
import type { FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import { NativePathPolicy, default_native_path_policy } from "./native-path";

// Electron 的 ASAR 包装会把用户档案当目录，并使首次异步创建同名目录失败。
const fs: typeof node_fs = process.versions.electron
  ? createRequire(import.meta.url)("original-fs")
  : node_fs;

// 扫描程序可能短暂占用刚写入的目录或文件。重命名与清理共用等待上限。
const FS_RETRY = Object.freeze({ maxRetries: 5, retryDelay: 200 });

/** 禁止覆盖时，调用方负责持有目标占用，重命名在每次尝试前复查目录项。 */
export interface NativeRenameOptions {
  readonly signal?: AbortSignal | undefined;
  readonly overwrite?: boolean;
}

/**
 * 删除选项只暴露项目实际使用的安全子集。
 */
export interface NativeRemoveOptions {
  readonly recursive?: boolean;
  readonly force?: boolean;
  readonly retry?: boolean; // 共享环境准备在所有平台回收中断残留。
}

/**
 * 把第三方库返回的二进制对象收窄成 Node 写文件可稳定消费的 Uint8Array。
 */
export function normalize_native_file_bytes(content: unknown): Uint8Array {
  if (content instanceof Uint8Array) {
    return content;
  }
  if (content instanceof ArrayBuffer) {
    return new Uint8Array(content);
  }
  throw new TypeError("Binary file content must be a Uint8Array or ArrayBuffer.");
}

/**
 * Backend / worker 唯一文件系统门面，所有真实磁盘 IO 都先经过平台路径策略。
 */
export class NativeFs {
  /** 同步有界读取供工作区预览使用，字节捕获期间脚本和清理无法插入。 */
  public read_prefix(file_path: string, length: number): Buffer {
    return this.read_range_sync(file_path, 0, length);
  }

  /** 打开供调用方持有的原生文件句柄。调用方负责在所有结束路径关闭句柄。 */
  public async open_file(file_path: string, flags: string): Promise<FileHandle> {
    return await fs.promises.open(this.to_native_path(file_path), flags);
  }

  /** 同步按字节范围读取，供超长日志头尾有界预览使用，避免整文件读入内存。 */
  public read_range_sync(file_path: string, offset: number, length: number): Buffer {
    const handle = fs.openSync(this.to_native_path(file_path), "r");
    try {
      const buffer = Buffer.alloc(length);
      let count = 0;
      while (count < length) {
        const size = fs.readSync(handle, buffer, count, length - count, offset + count);
        if (size === 0) break;
        count += size;
      }
      return buffer.subarray(0, count);
    } finally {
      fs.closeSync(handle);
    }
  }

  /** 日志按字节定位，范围读取不把当天完整文件加载到内存。 */
  public async read_range(file_path: string, offset: number, length: number): Promise<Buffer> {
    const handle = await fs.promises.open(this.to_native_path(file_path), "r");
    try {
      const buffer = Buffer.alloc(length);
      let count = 0;
      while (count < length) {
        const result = await handle.read(buffer, count, length - count, offset + count);
        if (result.bytesRead === 0) break;
        count += result.bytesRead;
      }
      return buffer.subarray(0, count);
    } finally {
      await handle.close();
    }
  }

  /** 同步追加前只检查末尾一个字节，隔开异常退出留下的尾行。 */
  public read_last_byte(file_path: string): number | null {
    const handle = fs.openSync(this.to_native_path(file_path), "r");
    try {
      const size = fs.fstatSync(handle).size;
      if (size === 0) return null;
      const buffer = Buffer.alloc(1);
      fs.readSync(handle, buffer, 0, 1, size - 1);
      return buffer[0] ?? null;
    } finally {
      fs.closeSync(handle);
    }
  }

  /**
   * path_policy 是 Windows 长路径和跨平台路径身份的唯一策略入口。
   */
  public constructor(private readonly path_policy: NativePathPolicy = default_native_path_policy) {}

  /**
   * 将业务路径转换为可传给 Node / 原生模块的文件系统路径。
   */
  public to_native_path(file_path: string): string {
    return this.path_policy.to_native_path(file_path);
  }

  /**
   * 生成用于路径比较的稳定身份。
   */
  public to_identity_path(file_path: string): string {
    return this.path_policy.to_identity_path(file_path);
  }

  /**
   * 判断路径是否存在。缺失和不可访问都按 false 处理，匹配 Node existsSync 语义。
   */
  public exists(target_path: string): boolean {
    return fs.existsSync(this.to_native_path(target_path));
  }

  /**
   * 读取文件或目录状态，调用方根据业务语义判断文件类型。
   */
  public stat(target_path: string): node_fs.Stats {
    return fs.statSync(this.to_native_path(target_path));
  }

  /** 异步读取文件或目录状态，避免高频路径阻塞主事件循环。 */
  public stat_async(target_path: string): Promise<node_fs.Stats> {
    return fs.promises.stat(this.to_native_path(target_path));
  }

  /** 读取入口本身，保留目录链接与失效链接的身份。 */
  public lstat(target_path: string): node_fs.Stats {
    return fs.lstatSync(this.to_native_path(target_path));
  }

  /** 异步检查目录项本身，避免清理过程沿链接读取目标状态。 */
  public lstat_async(target_path: string): Promise<node_fs.Stats> {
    return fs.promises.lstat(this.to_native_path(target_path));
  }

  /** 失效链接仍占用名称，只有 `ENOENT` 表示缺失，权限和 IO 错误继续上报。 */
  public async entry_exists_async(target_path: string): Promise<boolean> {
    try {
      await this.lstat_async(target_path);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  }

  /** 读取链接保存的目标文本，调用方按原入口位置解释相对目标。 */
  public read_link(link_path: string): string {
    return fs.readlinkSync(this.to_native_path(link_path));
  }

  /**
   * 解析现存路径的真实位置，供受控根目录检查阻断符号链接越界。
   */
  public real_path(target_path: string): string {
    return fs.realpathSync.native(this.to_native_path(target_path));
  }

  /** 异步解析现存路径的真实位置，供非阻塞目录扫描使用。 */
  public real_path_async(target_path: string): Promise<string> {
    return fs.promises.realpath(this.to_native_path(target_path));
  }

  /**
   * 读取目录项名称，供只关心文件名的列表场景使用。
   */
  public read_dir_names(directory: string): string[] {
    return fs.readdirSync(this.to_native_path(directory));
  }

  /**
   * 读取目录项和类型信息，供递归扫描避免额外 stat。
   */
  public read_dirents(directory: string): node_fs.Dirent[] {
    return fs.readdirSync(this.to_native_path(directory), { withFileTypes: true });
  }

  /** 异步扫描时保留目录项类型，供调用方区分实体目录与链接。 */
  public read_dirents_async(directory: string): Promise<node_fs.Dirent[]> {
    return fs.promises.readdir(this.to_native_path(directory), { withFileTypes: true });
  }

  /** 排他分配临时目录，返回值保留平台原生路径格式。 */
  public async make_temp_dir(prefix: string): Promise<string> {
    return await fs.promises.mkdtemp(this.to_native_path(prefix));
  }

  /** 原子占用新会话目录，碰撞由调用方重新生成身份。 */
  public async make_dir_exclusive(directory: string): Promise<void> {
    await fs.promises.mkdir(this.to_native_path(directory));
  }

  /** 深层文件写入不会可靠更新时间，工作区由宿主显式记录最近使用。 */
  public async touch_directory(directory: string): Promise<void> {
    const now = new Date();
    await fs.promises.utimes(this.to_native_path(directory), now, now);
  }

  /**
   * 判断目录创建是否可以跳过。空目录和文件系统根都不是可创建的业务目录。
   */
  private should_skip_make_dir(directory: string): boolean {
    return directory === "" || this.path_policy.is_filesystem_root(directory);
  }

  /**
   * 异步递归创建目录，和同步入口共享根目录 no-op 语义。
   */
  public async make_dir_async(directory: string): Promise<void> {
    if (this.should_skip_make_dir(directory)) {
      return;
    }
    await fs.promises.mkdir(this.to_native_path(directory), { recursive: true });
  }

  /**
   * 递归创建目录。空目录和文件系统根目录视为已存在，无需额外动作。
   */
  public make_dir(directory: string): void {
    if (this.should_skip_make_dir(directory)) {
      return;
    }
    fs.mkdirSync(this.to_native_path(directory), { recursive: true });
  }

  /**
   * 确保目标文件的父目录存在。
   */
  public ensure_parent_dir(file_path: string): void {
    this.make_dir(path.dirname(file_path));
  }

  /**
   * 同步读取二进制文件。
   */
  public read_file(file_path: string): Buffer {
    return fs.readFileSync(this.to_native_path(file_path));
  }

  /**
   * 同步读取文本文件。
   */
  public read_text_file(file_path: string, encoding: BufferEncoding = "utf-8"): string {
    return fs.readFileSync(this.to_native_path(file_path), encoding);
  }

  /** 异步读取文本文件，供技能扫描与轻量变更清单读取使用。 */
  public read_text_file_async(
    file_path: string,
    encoding: BufferEncoding = "utf-8",
  ): Promise<string> {
    return fs.promises.readFile(this.to_native_path(file_path), encoding);
  }

  /** 流式读取大文件，仍复用平台长路径策略。 */
  public create_read_stream(file_path: string): node_fs.ReadStream {
    return fs.createReadStream(this.to_native_path(file_path));
  }

  /** 流式写入大文件，并同步补齐父目录后立即返回 writable。 */
  public create_write_stream(file_path: string): node_fs.WriteStream {
    this.ensure_parent_dir(file_path);
    return fs.createWriteStream(this.to_native_path(file_path));
  }

  /** 创建父目录后写文件。`wx` 拒绝覆盖已有文件，`mode` 仅约束新文件。 */
  public async write_file(
    file_path: string,
    data: string | Uint8Array,
    options?: { mode?: number; flag?: "wx" },
  ): Promise<void> {
    await this.make_dir_async(path.dirname(file_path));
    await fs.promises.writeFile(this.to_native_path(file_path), data, options);
  }

  /**
   * 同步写入二进制或文本文件，并在写入前创建父目录。
   */
  public write_file_sync(file_path: string, data: string | Uint8Array): void {
    this.ensure_parent_dir(file_path);
    fs.writeFileSync(this.to_native_path(file_path), data);
  }

  /** 排他创建空文件，成功返回后由调用者负责清理。 */
  public create_file_exclusive(file_path: string): void {
    this.ensure_parent_dir(file_path);
    fs.closeSync(fs.openSync(this.to_native_path(file_path), "wx"));
  }

  /**
   * 同步追加日志文本。日志目录缺失时由门面补齐。
   */
  public append_text_file(file_path: string, text: string): void {
    this.ensure_parent_dir(file_path);
    fs.appendFileSync(this.to_native_path(file_path), text, "utf-8");
  }

  /**
   * 同步重命名路径，调用方负责校验业务边界。
   */
  public rename(source_path: string, destination_path: string): void {
    this.ensure_parent_dir(destination_path);
    fs.renameSync(this.to_native_path(source_path), this.to_native_path(destination_path));
  }

  /** 只重试 Windows 上的短暂占用。移动成功后先交由调用方登记，避免取消打断回滚记录。 */
  public async rename_async(
    source_path: string,
    destination_path: string,
    { signal, overwrite = true }: NativeRenameOptions = {},
  ): Promise<void> {
    signal?.throwIfAborted();
    await this.make_dir_async(path.dirname(destination_path));
    const source = this.to_native_path(source_path);
    const destination = this.to_native_path(destination_path);
    for (let retry = 0; ; retry++) {
      if (!overwrite && (await this.entry_exists_async(destination_path))) {
        throw Object.assign(new Error(`Destination already exists: ${destination_path}`), {
          code: "EEXIST",
          path: destination_path,
        });
      }
      signal?.throwIfAborted();
      try {
        return await fs.promises.rename(source, destination);
      } catch (error) {
        signal?.throwIfAborted();
        if (
          !this.path_policy.is_windows() ||
          retry >= FS_RETRY.maxRetries ||
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "EPERM" && error.code !== "EBUSY")
        )
          throw error;
      }
      try {
        await setTimeout(FS_RETRY.retryDelay * (retry + 1), undefined, { signal });
      } catch (error) {
        signal?.throwIfAborted(); // 定时器包装为 AbortError，任务需要原始取消原因。
        throw error;
      }
    }
  }

  /**
   * 同步复制单个文件，调用方负责决定覆盖语义。
   */
  public copy_file(source_path: string, destination_path: string): void {
    this.ensure_parent_dir(destination_path);
    fs.copyFileSync(this.to_native_path(source_path), this.to_native_path(destination_path));
  }

  /** 同目录临时文件完整复制后才替换目标，复制或替换失败保留已有目标。 */
  public copy_file_atomic(source_path: string, destination_path: string): void {
    this.replace_file_atomic(destination_path, (temporary) =>
      this.copy_file(source_path, temporary),
    );
  }

  /** 完整写入同目录临时文件后替换目标，供需要保留旧文件的保存入口使用。 */
  public write_file_atomic(file_path: string, data: string | Uint8Array): void {
    this.replace_file_atomic(file_path, (temporary) => this.write_file_sync(temporary, data));
  }

  /** 复制与写入共用替换及失败清理，清理异常与原始异常一起保留。 */
  private replace_file_atomic(
    destination_path: string,
    prepare: (temporary: string) => void,
  ): void {
    // 在真实目标同目录替换，保留文件软链接，也支持链接和目标分处不同卷。
    const entry = fs.lstatSync(this.to_native_path(destination_path), { throwIfNoEntry: false });
    const target_path = entry?.isSymbolicLink()
      ? this.real_path(destination_path)
      : destination_path;
    const temporary_path = path.join(path.dirname(target_path), `.${randomUUID()}.tmp`);
    try {
      prepare(temporary_path);
      this.rename(temporary_path, target_path);
    } catch (cause) {
      try {
        // 准备失败可能尚未建立临时文件，缺失时清理已完成。
        this.unlink(temporary_path, { force: true });
      } catch (cleanup_error) {
        throw new AggregateError([cause, cleanup_error], "File replacement and cleanup failed.", {
          cause,
        });
      }
      throw cause;
    }
  }

  /** 复制实体文件与目录，跳过链接。Windows 的 cp 会展开目录联接。 */
  public async copy_dir_async(source_path: string, destination_path: string): Promise<void> {
    await fs.promises.cp(this.to_native_path(source_path), this.to_native_path(destination_path), {
      recursive: true,
      filter: async (source) => !(await fs.promises.lstat(source)).isSymbolicLink(),
    });
  }

  /** Electron 同步递归删除无法可靠处理只读属性。异步删除直接使用 Node 的重试机制。 */
  public async remove_async(target_path: string, options: NativeRemoveOptions = {}): Promise<void> {
    const { retry, ...flags } = options;
    await fs.promises.rm(
      this.to_native_path(target_path),
      this.path_policy.is_windows() || retry ? { ...flags, ...FS_RETRY } : flags,
    );
  }

  /**
   * 同步删除单个文件，语义等同 unlinkSync。
   */
  public unlink(target_path: string, options: Pick<NativeRemoveOptions, "force"> = {}): void {
    try {
      fs.unlinkSync(this.to_native_path(target_path));
    } catch (error) {
      // 临时文件可能尚未创建。只有明确允许缺失的清理操作忽略 ENOENT。
      if (options.force && error instanceof Error && "code" in error && error.code === "ENOENT")
        return;
      throw error;
    }
  }

  /** 创建绝对目标的目录链接，Windows 使用无需提权的目录联接。 */
  public create_directory_link(target_path: string, link_path: string): void {
    fs.symlinkSync(
      this.to_native_path(path.resolve(target_path)),
      this.to_native_path(link_path),
      process.platform === "win32" ? "junction" : "dir",
    );
  }

  /**
   * 删除空目录，迁移清理旧目录时保留 rmdir 的严格语义。
   */
  public remove_empty_dir(directory: string): void {
    fs.rmdirSync(this.to_native_path(directory));
  }
}

/**
 * 默认 NativeFs 实例，生产代码只共享这个门面而不直接触碰 node:fs。
 */
export const default_native_fs = new NativeFs();
