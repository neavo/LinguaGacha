import { AsyncLocalStorage } from "node:async_hooks";
import type {
  SqliteDatabase,
  SqliteExecutor,
  SqliteValue,
} from "@earendil-works/pi-durable/storage/sqlite";
import { AppError } from "../../shared/error";

/** 只读操作传 `false`，写批次在关闭连接时才确定是否已有提交。 */
type DatabaseOperation = <T>(
  callback: (database: SqliteDatabase) => Promise<T>,
  write: boolean | (() => boolean),
) => Promise<T>;
/** 同一批次沿异步调用链复用连接，其他请求仍由工程队列调度。 */
export class AgentDatabaseAccess implements SqliteDatabase {
  private readonly scope = new AsyncLocalStorage<{
    database: SqliteDatabase;
    active: boolean;
    written: boolean;
  }>(); // 上下文只沿本批异步调用传播。
  private readonly pending = new Set<Promise<unknown>>(); // 关闭仅等待已受理操作，错误由原调用者消费。
  private closed = false; // 拒绝新入口，已受理批次仍可完成。
  /** 数据库层注入统一调度，适配器负责 SDK 批次和访问有效期。 */
  public constructor(private readonly operation: DatabaseOperation) {}
  /** 批次内复用句柄，无关调用回到工程队列。 */
  private run_operation<T>(
    callback: (database: SqliteDatabase) => Promise<T>,
    write: boolean | (() => boolean) = false,
  ): Promise<T> {
    const current = this.scope.getStore();
    if (current) {
      if (!current.active) return Promise.reject(new AppError("runtime.cancelled"));
      return callback(current.database).then((result) => {
        if (typeof write === "function" ? write() : write) current.written = true;
        return result;
      });
    }
    if (this.closed) return Promise.reject(new AppError("runtime.cancelled"));
    const result = this.operation(callback, write);
    this.pending.add(result);
    void result.then(
      () => this.pending.delete(result),
      () => this.pending.delete(result),
    );
    return result;
  }

  /** 文档读取也会调用 `transaction`，只读批次始终按未写入收尾。 */
  public read_batch<T>(callback: () => Promise<T>): Promise<T> {
    return this.run_batch(callback, false);
  }

  /** 建表和登记共享连接，分别由 SDK 和产品事务提交。 */
  public write_batch<T>(callback: () => Promise<T>): Promise<T> {
    return this.run_batch(callback, true);
  }

  /** 批次结束后撤销访问，防止派生任务继续使用已归还的连接。 */
  private run_batch<T>(callback: () => Promise<T>, writable: boolean): Promise<T> {
    let written = false;
    return this.run_operation(
      async (database) => {
        const scope = { database, active: true, written: false };
        try {
          return await this.scope.run(scope, callback);
        } finally {
          scope.active = false;
          written = scope.written;
        }
      },
      writable ? () => written : false,
    );
  }

  /** 执行 SDK 建表和迁移脚本。 */
  public exec(sql: string): Promise<void> {
    return this.run_operation((db) => db.exec(sql), true);
  }

  /** 执行无需返回结果的参数化写入。 */
  public run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.run_operation((db) => db.run(sql, ...params), true);
  }

  /** 返回受影响行数，供 SDK 核对条件写入。 */
  public runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.run_operation((db) => db.runCounted(sql, ...params), true);
  }

  /** 单行查询允许记录不存在。 */
  public get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.run_operation((db) => db.get<T>(sql, ...params));
  }

  /** 按查询顺序读取当前页。 */
  public all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.run_operation((db) => db.all<T>(sql, ...params));
  }
  /** 回调使用 SDK 专属事务句柄，避免再次排队造成自锁。 */
  public transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.run_operation((db) => db.transaction(callback), true);
  }
  /** 先关闭入口，再等待已受理操作收尾。 */
  public async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.pending);
  }
}
