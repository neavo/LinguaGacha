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
  constructor(private readonly database: AgentDatabaseAccess) {}

  /** 批次只包含直接存储访问，防止持有连接等待 SDK 会话队列。 */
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

  /** 登记工作区已生成的身份前先清空无主会话表，与激活指针一起原子提交；只能在无活跃 Harness 时执行。 */
  public async create(id: string): Promise<AgentChatRecord> {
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
    return { id, data };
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

  /** SDK 借用同一工程队列，由产品 Store 统一收尾。 */
  public async open_storage(): Promise<SqliteStorage> {
    // SDK 关闭后仍允许产品层重置和上传收尾。
    const storage = await this.read_batch(() =>
      SqliteStorage.open({
        exec: (sql) => this.database.exec(sql),
        run: (sql, ...params) => this.database.run(sql, ...params),
        runCounted: (sql, ...params) => this.database.runCounted(sql, ...params),
        get: (sql, ...params) => this.database.get(sql, ...params),
        all: (sql, ...params) => this.database.all(sql, ...params),
        transaction: (callback) => this.database.transaction(callback),
        close: async () => {},
      }),
    );
    // 先进入 SDK 的串行队列，再批量读取数据库，避免两条队列反向等待。
    const batch =
      <Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) =>
      (...args: Args): Promise<Result> =>
        this.read_batch(() => read(...args));
    storage.entry = batch(storage.entry.bind(storage)) as SqliteStorage["entry"];
    storage.scanEntries = batch(storage.scanEntries.bind(storage));
    storage.findLatestHeadMarker = batch(storage.findLatestHeadMarker.bind(storage));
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
