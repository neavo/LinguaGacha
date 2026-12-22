import { randomUUID } from "node:crypto";
import path from "node:path";
import { compare_app_version, parse_app_version } from "../../shared/app-version";
import type { ProjectPreview } from "../../shared/project-preview";
import { read_project_file_version } from "./project-file-version";
import { read_project_preview } from "./project-preview";
import { Database } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import * as AppErrors from "../../shared/error";
import { database_error, database_cleanup_error } from "./database-error";
import {
  initialize_new_project_database,
  run_project_database_migrations,
} from "../migration/database-migrations";
import { ZstdTool } from "./zstd-tool";
import { AgentChatStorage } from "./agent-chat-storage";
import { ProjectDatabaseAccess } from "./project-database-access";
import { AgentDatabaseAccess } from "./agent-database-access";
export { ProjectDatabaseAccess } from "./project-database-access";
export type {
  ProjectDatabaseWrite,
  ProjectAssetRecord,
  ProjectItemTranslationWrite,
} from "./project-database-access";
const SQLITE_AUTO_VACUUM_FULL = 1; // SQLite 的 FULL 物理回收模式。
const SQLITE_BUSY_TIMEOUT_MS = 5000; // 版本查询与 WAL 配置均受等待上限约束。
const SQLITE_WAL_SUFFIX = "-wal";
const SQLITE_SIDECAR_SUFFIXES = [SQLITE_WAL_SUFFIX, "-shm"] as const; // WAL 与 SQLite 共享内存索引。
const PROJECT_FILE_SUFFIXES = ["", ...SQLITE_SIDECAR_SUFFIXES] as const; // 替换和删除同时处理主文件、WAL 与共享索引。
/**
 * `write` 启用写入。`query` 在调用方确认前禁止写入。
 * `read_only` 关闭时不会合并 WAL，也不会清理自己创建的副文件。
 */
type ProjectConnectionMode = "write" | "query" | "read_only";
/** 关闭失败的连接仍由数据库层持有，以便再次回收。 */
interface ProjectDatabaseConnectionRecord {
  readonly identity_path: string;
  readonly normalized_path: string;
  readonly db: Database;
  readonly access: NodeSqliteDatabase;
}
/** 工程队列独立于物理连接，等待中的工作不会提前打开 SQLite。 */
export class ProjectDatabase {
  private readonly connection_records = new Map<string, ProjectDatabaseConnectionRecord>(); // 保存在途及关闭失败的连接。
  private readonly queues = new Map<string, Promise<void>>(); // 完成屏障独立于连接寿命。
  private readonly storage_maintenance_deferred_paths = new Set<string>(); // 整理失败在当前实例内暂缓。
  /** 提前核对资产压缩能力，使工程入口及时报告运行环境缺失。 */
  public constructor(
    private readonly current_app_version: string,
    private readonly native_fs: NativeFs = default_native_fs,
  ) {
    if (!ZstdTool.isRuntimeAvailable()) throw new AppErrors.AppError("runtime.capability_missing");
  }
  /** 失败交给调用者，队列保留完成屏障让后续批次继续；按规范路径身份索引，使 Windows 大小写差异走同一连接与事务队列。 */
  private async schedule<T>(project_path: string, operation: () => Promise<T>): Promise<T> {
    const identity = this.native_fs.to_identity_path(project_path);
    const previous = this.queues.get(identity) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.queues.set(identity, tail);
    try {
      return await result;
    } finally {
      if (this.queues.get(identity) === tail) this.queues.delete(identity);
    }
  }
  /** 等待已受理批次后，重试回收关闭失败留下的连接。 */
  public async close(): Promise<void> {
    await Promise.all(this.queues.values());
    const errors: unknown[] = [];
    for (const record of this.connection_records.values()) {
      try {
        this.close_connection_record(record);
      } catch (error) {
        errors.push(error);
      }
    }
    this.storage_maintenance_deferred_paths.clear();
    if (errors.length)
      throw new AggregateError(errors, "Failed to close project database connections.");
  }
  /** 排在工程在途操作之后关闭，避免卸载截断事务。 */
  public async close_project(project_path: string): Promise<void> {
    await this.schedule(project_path, async () => {
      const record = this.connection_records.get(this.native_fs.to_identity_path(project_path));
      if (record) this.close_connection_record(record);
    });
  }
  /** 同一工程批次先查询版本，确认满足后才启用写入和迁移。 */
  public async prepare(
    project_path: string,
    confirmed_target_app_version?: unknown,
  ): Promise<void> {
    await this.use_connection(
      project_path,
      async (record) => {
        const target = read_project_file_version(record.db);
        const current = parse_app_version(this.current_app_version)!;
        if (
          target &&
          compare_app_version(target, current) > 0 &&
          confirmed_target_app_version !== target.value
        ) {
          throw new AppErrors.AppError("project.newer_app_version", {
            public_details: {
              target_app_version: target.value,
              current_app_version: current.value,
            },
          });
        }
        this.enable_project_writes(record);
        try {
          run_project_database_migrations(record.db, this.current_app_version);
        } catch (error) {
          throw database_error(error, project_path, "migration");
        }
        this.apply_project_storage_mode(record.normalized_path, record.db);
      },
      true,
      "query",
    );
  }
  /** 概览查询共享工程队列，读取事务使多条 SQL 消费同一快照。 */
  public read_project_preview(project_path: string): Promise<ProjectPreview> {
    return this.use_connection(
      project_path,
      async (record) => {
        record.db.exec("BEGIN");
        try {
          const preview = read_project_preview(record.db);
          record.db.exec("COMMIT");
          return preview;
        } catch (error) {
          try {
            record.db.exec("ROLLBACK");
          } catch (cleanup) {
            throw database_cleanup_error(error, cleanup);
          }
          throw error;
        }
      },
      false,
      "query",
    );
  }
  /** 导出包含 WAL 已提交数据的一致快照。调用方负责清理目标文件。 */
  public export_snapshot(project_path: string, output_path: string): Promise<void> {
    return this.schedule(project_path, () => {
      // 遗留 WAL 用只读连接保留原工程字节。无 WAL 时用可写连接清理本次打开创建的副文件。
      const mode = this.native_fs.exists(project_path + SQLITE_WAL_SUFFIX) ? "read_only" : "query";
      return this.execute_connection(
        project_path,
        async (record) => {
          if (mode === "query") record.db.exec("PRAGMA query_only=OFF"); // `query_only` 同样阻止写出目标文件。
          record.db.prepare("VACUUM INTO ?").run(this.native_fs.to_native_path(output_path));
        },
        false,
        mode,
      );
    });
  }

  /** 已关闭的工程也可能留有 WAL；搬迁在收尾后兼容跨文件系统。 */
  public move_project_file(source_path: string, target_path: string): Promise<void> {
    return this.schedule(source_path, async () => {
      const record = this.connection_records.get(this.native_fs.to_identity_path(source_path));
      if (record) this.close_connection_record(record);
      if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => this.native_fs.exists(source_path + suffix))) {
        await this.execute_connection(
          source_path,
          async ({ db }) => {
            db.prepare("PRAGMA schema_version").get();
          },
          false,
          "query",
        );
        if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => this.native_fs.exists(source_path + suffix)))
          throw new AppErrors.AppError("database.busy");
      }
      this.move_project_file_entry(source_path, target_path);
    });
  }

  /** 关闭前和实际改名共用预检。同一目录项的 WAL 归源工程，由关闭流程收尾。 */
  public check_rename_project_target(
    source_path: string,
    target_path: string,
  ): "same_file" | "vacant" {
    const read_entry = (file_path: string) => {
      try {
        return this.native_fs.lstat(file_path);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw new AppErrors.AppError("file.io_failed", { cause: error });
      }
    };
    const target = read_entry(target_path);
    if (target !== undefined) {
      if (
        !target.isSymbolicLink() &&
        this.native_fs.real_path(target_path) === this.native_fs.real_path(source_path)
      )
        return "same_file";
      throw new AppErrors.AppError("project.already_exists");
    }
    if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => read_entry(target_path + suffix) !== undefined))
      throw new AppErrors.AppError("project.already_exists");
    return "vacant";
  }

  /** 大小写变更可指向同一目录项；跨卷时完整复制目标后再删除源文件。 */
  private move_project_file_entry(source_path: string, target_path: string): void {
    let reserved = false;
    try {
      if (this.check_rename_project_target(source_path, target_path) === "vacant") {
        this.native_fs.create_file_exclusive(target_path);
        reserved = true;
      }
      this.native_fs.rename(source_path, target_path);
    } catch (cause) {
      let failure = cause;
      if (cause instanceof Error && "code" in cause && cause.code === "EXDEV") {
        try {
          if (reserved) {
            this.native_fs.unlink(target_path);
            reserved = false;
          }
          this.native_fs.copy_file_atomic(source_path, target_path);
          try {
            this.native_fs.unlink(source_path, { force: true });
          } catch (error) {
            // 源文件仍在原位时删除目标副本，让调用方继续按失败前路径恢复。
            try {
              this.native_fs.unlink(target_path, { force: true });
            } catch (cleanup) {
              throw database_cleanup_error(error, cleanup);
            }
            throw error;
          }
          return;
        } catch (copy_error) {
          failure = copy_error;
        }
      }
      if (reserved) {
        try {
          this.native_fs.unlink(target_path);
        } catch (cleanup) {
          throw database_cleanup_error(failure, cleanup);
        }
      }
      if (AppErrors.is_app_error(failure)) throw failure;
      if (failure instanceof Error && "code" in failure && failure.code === "EEXIST")
        throw new AppErrors.AppError("project.already_exists", { cause: failure });
      throw new AppErrors.AppError("file.io_failed", { cause: failure });
    }
  }

  /** 替换失败时恢复旧工程及其 WAL。备份清理失败按已提交错误报告。 */
  public replace_project_file(source_path: string, target_path: string): Promise<void> {
    return this.schedule(target_path, async () => {
      const backup_path = path.join(path.dirname(target_path), `.${randomUUID()}.tmp`);
      const moved: string[] = []; // 只恢复已经移开的文件，保留失败前仍在原位的文件。
      try {
        for (const suffix of PROJECT_FILE_SUFFIXES) {
          if (!this.native_fs.exists(target_path + suffix)) continue;
          this.native_fs.rename(target_path + suffix, backup_path + suffix);
          moved.push(suffix);
        }
        this.native_fs.rename(source_path, target_path);
      } catch (error) {
        const failure = database_error(error, target_path, "replace_file");
        try {
          for (const suffix of moved)
            this.native_fs.rename(backup_path + suffix, target_path + suffix);
        } catch (cleanup) {
          throw database_cleanup_error(
            failure,
            database_error(cleanup, target_path, "restore_file"),
          );
        }
        throw failure;
      }
      try {
        for (const suffix of moved) this.native_fs.unlink(backup_path + suffix, { force: true });
      } catch (cleanup) {
        throw this.committed_error(cleanup, target_path);
      }
    });
  }
  /** 删除工程主文件及其副文件，缺失的文件视为已删除。 */
  public remove_project_file(project_path: string): Promise<void> {
    return this.schedule(project_path, async () => {
      for (const suffix of PROJECT_FILE_SUFFIXES)
        this.native_fs.unlink(project_path + suffix, { force: true });
    });
  }
  /** 排他创建文件，失败时按提交状态决定是否删除本次新文件。 */
  public async create_project(
    project_path: string,
    initialize?: (writer: ProjectDatabaseAccess) => void,
  ): Promise<void> {
    await this.schedule(project_path, async () => {
      const normalized = path.resolve(project_path);
      const identity = this.native_fs.to_identity_path(normalized);
      try {
        this.native_fs.create_file_exclusive(normalized);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST")
          throw new AppErrors.AppError("project.already_exists", { cause: error });
        throw database_error(error, normalized, "create_file");
      }
      this.storage_maintenance_deferred_paths.delete(identity);
      try {
        await this.execute_connection(
          normalized,
          (record) =>
            this.execute_transaction(record, (writer) => {
              initialize_new_project_database(record.db, this.current_app_version);
              const now = new Date().toISOString();
              writer.upsert_meta_entries(normalized, { created_at: now, updated_at: now });
              initialize?.(writer);
            }),
          true,
          "create",
        );
      } catch (error) {
        if (AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed")
          throw error;
        try {
          const record = this.connection_records.get(identity);
          if (record) this.close_connection_record(record);
          this.native_fs.unlink(normalized, { force: true });
        } catch (cleanup) {
          throw database_cleanup_error(
            error,
            database_error(cleanup, normalized, "remove_created_file"),
          );
        }
        throw error;
      }
    });
  }
  /** 批次结束撤销句柄，阻止异步延续跨批次访问。 */
  public read<T>(project_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
    return this.use_connection(project_path, async (record) => {
      const reader = new ProjectDatabaseAccess(record.normalized_path, record.db, this.native_fs);
      try {
        return await callback(reader);
      } finally {
        reader.active = false;
      }
    });
  }
  /** 工程写入与 SDK 共用调度，事务内显式传递写入句柄。 */
  public transaction<T>(
    project_path: string,
    callback: (writer: ProjectDatabaseAccess) => T,
  ): Promise<T> {
    return this.use_connection(
      project_path,
      (record) => this.execute_transaction(record, callback),
      true,
    );
  }
  /** 复用 SDK 的提交与回滚协议，领域 SQL 保持同步。 */
  private async execute_transaction<T>(
    record: ProjectDatabaseConnectionRecord,
    callback: (writer: ProjectDatabaseAccess) => T,
  ): Promise<T> {
    const writer = new ProjectDatabaseAccess(record.normalized_path, record.db, this.native_fs);
    try {
      return await record.access.transaction(async () => callback(writer));
    } catch (error) {
      throw database_error(error, record.normalized_path, "transaction");
    } finally {
      writer.active = false;
    }
  }
  /** 在数据库串行读作用域内取得知识正文。 */
  public read_knowledge(project_path: string) {
    return this.read(project_path, (db) => db.read_knowledge(project_path));
  }

  /** 将工程元数据按键还原为 JSON 值。 */
  public get_all_meta(
    ...args: Parameters<ProjectDatabaseAccess["get_all_meta"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_all_meta"]>> {
    return this.read(args[0], (reader) => reader.get_all_meta(...args));
  }
  /** 按工程顺序读取资产清单，原稿正文按需另取。 */
  public get_all_asset_records(
    ...args: Parameters<ProjectDatabaseAccess["get_all_asset_records"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_all_asset_records"]>> {
    return this.read(args[0], (reader) => reader.get_all_asset_records(...args));
  }
  /** 只统计资产行数，避免加载文件清单。 */
  public get_asset_count(
    ...args: Parameters<ProjectDatabaseAccess["get_asset_count"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_asset_count"]>> {
    return this.read(args[0], (reader) => reader.get_asset_count(...args));
  }
  /** 按条目 ID 排序，并从资产清单补齐文件类型。 */
  public get_all_items(
    ...args: Parameters<ProjectDatabaseAccess["get_all_items"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_all_items"]>> {
    return this.read(args[0], (reader) => reader.get_all_items(...args));
  }
  /** 只统计条目行数，跳过正文解析。 */
  public get_item_count(
    ...args: Parameters<ProjectDatabaseAccess["get_item_count"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_item_count"]>> {
    return this.read(args[0], (reader) => reader.get_item_count(...args));
  }
  /** 按 ID 首次出现的顺序返回现存条目。 */
  public get_items_by_ids(
    ...args: Parameters<ProjectDatabaseAccess["get_items_by_ids"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_items_by_ids"]>> {
    return this.read(args[0], (reader) => reader.get_items_by_ids(...args));
  }
  /** 列表规则缺失时返回空数组，已有规则的结构错误向上传递。 */
  public get_rules(
    ...args: Parameters<ProjectDatabaseAccess["get_rules"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_rules"]>> {
    return this.read(args[0], (reader) => reader.get_rules(...args));
  }
  /** 文本规则用 `null` 区分缺失与已保存的空串。 */
  public get_rule_text(
    ...args: Parameters<ProjectDatabaseAccess["get_rule_text"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_rule_text"]>> {
    return this.read(args[0], (reader) => reader.get_rule_text(...args));
  }
  /** 读取解压后的原稿字节，路径不存在时返回 `null`。 */
  public read_asset_content(
    ...args: Parameters<ProjectDatabaseAccess["read_asset_content"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_asset_content"]>> {
    return this.read(args[0], (reader) => reader.read_asset_content(...args));
  }
  /** 会话只持有访问入口，实际连接由工程队列按读写模式取得。 */
  public open_agent_store(project_path: string): AgentChatStorage {
    const access = new AgentDatabaseAccess((callback, write) =>
      this.use_connection(
        project_path,
        (record) => callback(record.access),
        write,
        write === false ? "query" : "write", // 动态提交标记只用于可写批次。
      ),
    );
    return new AgentChatStorage(access);
  }
  /** 调度到当前批次时才打开连接，等待本身不持有文件。 */
  private use_connection<T>(
    project_path: string,
    callback: (record: ProjectDatabaseConnectionRecord) => Promise<T>,
    write: boolean | (() => boolean) = false,
    mode: ProjectConnectionMode = "write",
  ): Promise<T> {
    return this.schedule(project_path, () =>
      this.execute_connection(project_path, callback, write, mode),
    );
  }
  /** 先完成操作，再关闭连接。已提交的收尾失败不能被当作可重试写入。 */
  private async execute_connection<T>(
    project_path: string,
    callback: (record: ProjectDatabaseConnectionRecord) => Promise<T>,
    write: boolean | (() => boolean) = false,
    mode: ProjectConnectionMode | "create" = "write",
  ): Promise<T> {
    const writable = mode === "write" || mode === "create";
    // 只有 create_project 允许建立新库；访问已有工程时绝不静默创建空 .lg 或父目录。
    if (mode !== "create" && !this.native_fs.exists(project_path)) {
      throw new AppErrors.AppError("project.not_found", {
        public_details: { filename: path.basename(project_path) },
      });
    }
    const record = this.open_project_record(path.resolve(project_path), mode);
    let result: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      if (mode === "query") record.db.exec("PRAGMA query_only=ON");
      else if (writable) this.enable_project_writes(record, mode === "create");
      result = { ok: true, value: await callback(record) };
    } catch (error) {
      result = {
        ok: false,
        error: writable ? error : database_error(error, project_path, mode),
      };
    }
    try {
      this.close_connection_record(record);
    } catch (cleanup) {
      if (!result.ok) throw database_cleanup_error(result.error, cleanup);
      if (typeof write === "function" ? write() : write)
        throw this.committed_error(cleanup, project_path);
      throw cleanup;
    }
    if (!result.ok) throw result.error;
    return result.value;
  }
  /** 提交后关闭失败沿用已提交错误协议，调用者只能重载，不能重放写入。 */
  private committed_error(cause: unknown, project_path: string): AppErrors.AppError {
    if (AppErrors.is_app_error(cause) && cause.code === "data.committed_sync_failed") return cause;
    return new AppErrors.AppError("data.committed_sync_failed", {
      cause,
      public_details: { committed: true, action: "reload_project" },
      diagnostic_context: {
        operation: "close_after_commit",
        project: AppErrors.summarize_log_error_path(project_path),
      },
    });
  }

  /**
   * 取得可用连接，失败连接先关闭再重新初始化
   */
  private open_project_record(
    normalized_path: string,
    mode: ProjectConnectionMode | "create",
  ): ProjectDatabaseConnectionRecord {
    const identity_path = this.native_fs.to_identity_path(normalized_path);
    const cached = this.connection_records.get(identity_path);
    if (cached !== undefined) this.close_connection_record(cached);
    let record: ProjectDatabaseConnectionRecord | undefined;
    try {
      const db = new Database(this.native_fs.to_native_path(normalized_path), {
        timeout: SQLITE_BUSY_TIMEOUT_MS,
        readOnly: mode === "read_only",
      });
      // `query` 与 `read_only` 连接上的 SDK 事务走只读快照（`BEGIN`），避免在只读连接上申请写锁。
      const access_mode = mode === "write" || mode === "create" ? "read-write" : "read-only";
      record = {
        identity_path,
        normalized_path,
        db,
        access: new NodeSqliteDatabase(db, access_mode),
      };
      // 登记后再初始化，关闭失败仍由本实例持有并回收。
      this.connection_records.set(identity_path, record);
      return record;
    } catch (error) {
      const failure = database_error(error, normalized_path, "open");
      if (record !== undefined) {
        try {
          this.close_connection_record(record);
        } catch (cleanup) {
          throw database_cleanup_error(failure, cleanup);
        }
      }
      throw failure;
    }
  }

  /** 工程通过版本校验后才能切换到写入模式。 */
  private enable_project_writes(record: ProjectDatabaseConnectionRecord, creating = false): void {
    let operation = "query_only";
    try {
      record.db.exec("PRAGMA query_only=OFF");
      if (creating) {
        // WAL 会初始化首页，新库必须先选择 FULL 才能省去整库 VACUUM。
        operation = "auto_vacuum";
        record.db.exec("PRAGMA auto_vacuum=FULL");
      }
      operation = "journal_mode";
      record.db.exec("PRAGMA journal_mode=WAL");
      operation = "synchronous";
      record.db.exec("PRAGMA synchronous=NORMAL");
    } catch (error) {
      throw database_error(error, record.normalized_path, operation);
    }
  }

  /**
   * 将 .lg 物理回收模式统一为 FULL。整理暂缓不影响数据库事实读取，由后续实例重新尝试。
   */
  private apply_project_storage_mode(normalized_path: string, db: Database): void {
    const identity = this.native_fs.to_identity_path(normalized_path);
    if (this.storage_maintenance_deferred_paths.has(identity)) {
      return;
    }
    try {
      const row = db.prepare("PRAGMA auto_vacuum").get();
      if (Number(row?.["auto_vacuum"]) === SQLITE_AUTO_VACUUM_FULL) {
        return;
      }
      db.exec("PRAGMA auto_vacuum=FULL");
      db.exec("VACUUM");
    } catch {
      // 物理回收不改变业务数据语义。当前实例暂缓后续整理，已提交的迁移事实继续有效。
      this.storage_maintenance_deferred_paths.add(identity);
    }
  }

  /** 最后一个连接的 checkpoint 与副文件清理由 SQLite 正常关闭完成。 */
  private close_connection_record(record: ProjectDatabaseConnectionRecord): void {
    if (!record.db.isOpen) return;
    try {
      record.db.close();
    } catch (error) {
      throw database_error(error, record.normalized_path, "close");
    } finally {
      if (!record.db.isOpen) {
        this.connection_records.delete(record.identity_path);
      }
    }
  }
}
