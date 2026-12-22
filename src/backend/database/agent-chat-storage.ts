import { is_json_record } from "../../domain/json";
import { AgentDatabaseAccess } from "./agent-database-access";
import { SqliteStorage, type SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { AgentFileAttachment } from "../../shared/agent";
import { AppError } from "../../shared/error";
import { PROJECT_BUSINESS_TABLES } from "./project-schema";

export const ACTIVE_AGENT_CHAT_KEY = "active_chat"; // `meta` 表中指向当前激活对话的键名

export type AgentChatRecord = {
  id: string;
  data: { documentKey?: string; uploads: AgentFileAttachment[] };
};

/** 工程上的产品登记与 SDK 存储。访问入口由服务关闭，不由 Harness 关闭。 */
export class AgentChatStorage {
  /** 工程队列由外层持有，SDK 只借用连接。 */
  constructor(private readonly database: AgentDatabaseAccess) {}

  /** 仅用于直接存储访问，或尚未交付且没有并发工作的会话恢复。 */
  public read_batch<T>(callback: () => Promise<T>): Promise<T> {
    return this.database.read_batch(callback);
  }

  /** 从激活指针恢复登记，并校验工程文件携带的上传路径。 */
  public read(): Promise<AgentChatRecord | null> {
    return this.read_batch(() => this.read_record());
  }

  /** 在读批次内解析激活指针与上传记录，并拒绝损坏或不合规的结构。 */
  private async read_record(): Promise<AgentChatRecord | null> {
    const active = await this.database.get<{ value: string }>(
      "SELECT value FROM meta WHERE key = ?",
      ACTIVE_AGENT_CHAT_KEY,
    );
    if (active === undefined) return null;
    const id: unknown = JSON.parse(active.value);
    if (typeof id !== "string" || id === "") throw new AppError("file.invalid_structure");
    const row = await this.database.get<{ data: string }>(
      "SELECT data FROM agent_chats WHERE id = ?",
      id,
    );
    if (row === undefined) throw new AppError("file.invalid_structure");
    const data: unknown = JSON.parse(row.data);
    if (!is_json_record(data)) throw new AppError("file.invalid_structure");
    const uploads = "uploads" in data ? data.uploads : [];
    if (!Array.isArray(uploads) || !uploads.every(is_upload_record))
      throw new AppError("file.invalid_structure");
    const documentKey = "documentKey" in data ? data.documentKey : undefined;
    if (documentKey !== undefined && (typeof documentKey !== "string" || documentKey === ""))
      throw new AppError("file.invalid_structure");
    return {
      id,
      data: {
        ...(documentKey === undefined ? {} : { documentKey }),
        uploads,
      },
    };
  }

  /** 首次激活独占会话表。登记与清理原子提交，随后在同一连接上初始化 SDK。 */
  public create(id: string): Promise<{ record: AgentChatRecord; storage: SqliteStorage }> {
    return this.database.write_batch(async () => {
      const data: AgentChatRecord["data"] = { uploads: [] };
      await this.database.transaction(async (tx) => {
        await clear_chat_tables(tx);
        await tx.run("INSERT INTO agent_chats (id, data) VALUES (?, ?)", id, JSON.stringify(data));
        await tx.run(
          "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          ACTIVE_AGENT_CHAT_KEY,
          JSON.stringify(id),
        );
      });
      return { record: { id, data }, storage: await this.initialize_storage() };
    });
  }

  /** 工程副本获得独立本机目录，已提交的 SDK 文档继续使用原键。 */
  public async replace_id(record: AgentChatRecord, id: string): Promise<AgentChatRecord> {
    const data = { ...record.data, documentKey: record.data.documentKey ?? record.id };
    await this.database.transaction(async (tx) => {
      await tx.run(
        "UPDATE agent_chats SET id = ?, data = ? WHERE id = ?",
        id,
        JSON.stringify(data),
        record.id,
      );
      await tx.run(
        "UPDATE meta SET value = ? WHERE key = ?",
        JSON.stringify(id),
        ACTIVE_AGENT_CHAT_KEY,
      );
    });
    return { id, data };
  }

  /** 上传登记在同一事务内读改写，并发上传不会覆盖彼此。 */
  public async save_upload(id: string, file: AgentFileAttachment): Promise<void> {
    await this.database.transaction(async (tx) => {
      const row = await tx.get<{ data: string }>("SELECT data FROM agent_chats WHERE id = ?", id);
      if (row === undefined) throw new AppError("runtime.cancelled");
      const data = JSON.parse(row.data) as AgentChatRecord["data"];
      data.uploads = [...(data.uploads ?? []), file];
      await tx.run("UPDATE agent_chats SET data = ? WHERE id = ?", JSON.stringify(data), id);
    });
  }

  /** 重开时 SDK 可能迁移表结构，必须使用可写连接。 */
  public open_storage(): Promise<SqliteStorage> {
    return this.database.write_batch(() => this.initialize_storage());
  }

  /** SDK 关闭后产品层仍需重置或保存上传记录，连接寿命由工程队列管理。 */
  private async initialize_storage(): Promise<SqliteStorage> {
    const storage = await SqliteStorage.open({
      exec: (sql) => this.database.exec(sql),
      run: (sql, ...params) => this.database.run(sql, ...params),
      runCounted: (sql, ...params) => this.database.runCounted(sql, ...params),
      get: (sql, ...params) => this.database.get(sql, ...params),
      all: (sql, ...params) => this.database.all(sql, ...params),
      transaction: (callback) => this.database.transaction(callback),
      close: async () => {},
    });
    // 在 SDK 进入存储方法后再申请读批次，避免持有工程队列等待 SDK。
    const batch =
      <Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) =>
      (...args: Args): Promise<Result> =>
        this.read_batch(() => read(...args));
    storage.entry = batch(storage.entry.bind(storage)) as SqliteStorage["entry"];
    storage.scanEntries = batch(storage.scanEntries.bind(storage));
    storage.findLatestHeadMarker = batch(storage.findLatestHeadMarker.bind(storage));
    storage.document = batch(storage.document.bind(storage));
    return storage;
  }

  /** 只能在 Harness 关闭后执行。原稿和其它工程事实不参与会话重置。 */
  public async reset(): Promise<void> {
    await this.database.transaction(async (tx) => {
      await clear_chat_tables(tx);
      await tx.run("DELETE FROM meta WHERE key = ?", ACTIVE_AGENT_CHAT_KEY);
    });
  }

  /** 拒绝新访问并等待已经接受的操作完成。 */
  public close(): Promise<void> {
    return this.database.close();
  }
}

/** 清空全部非业务表（SDK 持久表）与产品对话登记，保留工程原稿和其它业务表。 */
async function clear_chat_tables(tx: SqliteExecutor): Promise<void> {
  const tables = await tx.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  for (const { name } of tables) {
    if (PROJECT_BUSINESS_TABLES.has(name)) continue;
    await tx.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
  }
  await tx.run("DELETE FROM agent_chats");
}

/** 校验从工程文件读取的上传登记项，防止篡改路径越出 `uploads/` 目录。 */
function is_upload_record(value: unknown): value is AgentFileAttachment {
  if (!is_json_record(value)) return false;
  const { kind, uploadId, name, path, size, imageMimeType } = value;
  return (
    kind === "file" &&
    typeof uploadId === "string" &&
    uploadId !== "" &&
    typeof name === "string" &&
    typeof path === "string" &&
    /^uploads\/[^/\\:]+$/u.test(path) &&
    !path.includes("\0") &&
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    (imageMimeType === null || typeof imageMimeType === "string")
  );
}
