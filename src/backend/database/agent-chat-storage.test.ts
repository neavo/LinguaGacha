import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineDoc,
  defineDocFamily,
  Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, it, vi } from "vitest";

import { uploaded_file } from "../../test/agent-upload-fixture";
import { ACTIVE_AGENT_CHAT_KEY } from "./agent-chat-storage";
import { ProjectDatabase } from "./database-operations";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** 为工程及 SQLite 副文件预留独立目录，工程文件由建库入口创建。 */
function create_temp_file(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return path.join(root, "project.lg");
}

it("SDK 与工程并发提交，复制 lg 恢复对话，重置只清除对话数据", async () => {
  const file = create_temp_file("lg-agent-db-");
  const copy = path.join(path.dirname(file), "copy.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file, (w) => w.set_meta(file, "probe", "测试"));
  const store = database.open_agent_store(file);
  const { storage } = await store.create("-t75szF5");
  const state = defineDoc({
    kind: "test.counter",
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ count: 0 }),
  });
  const sdk_options = { models: createModels(), registry: createRegistry() };
  const harness = await Harness.open(storage, sdk_options, BACKGROUND_CONTEXT);
  const conversation = await harness.root(BACKGROUND_CONTEXT);
  try {
    // 在真实 SDK SQL 事务内暂停并回滚，验证工程写入与读取严格串行等待。
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const orig_tx = NodeSqliteDatabase.prototype.transaction;
    vi.spyOn(NodeSqliteDatabase.prototype, "transaction").mockImplementationOnce(function <T>(
      this: NodeSqliteDatabase,
      cb: (tx: SqliteExecutor) => Promise<T>,
    ): Promise<T> {
      return orig_tx.call(this, async (tx) => {
        await cb(tx);
        entered.resolve();
        await release.promise;
        throw new Error("SDK rollback");
      }) as Promise<T>;
    });
    const sdk_write = store.save_upload("-t75szF5", uploaded_file("rolled-back"));
    const rejected = expect(sdk_write).rejects.toThrow("SDK rollback");
    await entered.promise;
    const meta_write = database.transaction(file, (w) => w.set_meta(file, "test_marker", 123));
    let read_done = false;
    const queued_read = database.get_all_meta(file).then((m) => ((read_done = true), m));
    await Promise.resolve();
    expect(read_done).toBe(false);
    release.resolve();
    await rejected;
    await meta_write;
    expect(await queued_read).toHaveProperty("test_marker", 123);
    expect((await store.read())?.data.uploads).toEqual([]);

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        Promise.all([
          harness.commit(async (tx) => {
            (await tx.doc(state)).count++;
            await tx.appendEntry(conversation.id, { kind: "test.entry", data: i });
          }, BACKGROUND_CONTEXT),
          database.transaction(file, (w) => w.set_meta(file, "progress", i)),
          store.save_upload("-t75szF5", uploaded_file(String(i))),
        ]),
      ),
    );
    expect((await store.read())?.data.uploads).toHaveLength(10);
    expect(await harness.snapshot(state, BACKGROUND_CONTEXT)).toEqual({ count: 10 });
    expect(fs.existsSync(file + "-wal")).toBe(false);
    fs.copyFileSync(file, copy);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await store.close();
    await database.close();
  }

  const reopened = new ProjectDatabase("1.0.0");
  const restored = reopened.open_agent_store(copy);
  try {
    const sdk = await Harness.open(await restored.open_storage(), sdk_options, BACKGROUND_CONTEXT);
    expect((await restored.read())?.id).toBe("-t75szF5");
    expect(await sdk.snapshot(state, BACKGROUND_CONTEXT)).toEqual({ count: 10 });
    await sdk.close(BACKGROUND_CONTEXT);

    await restored.reset();
    expect(await restored.read()).toBeNull();
    const empty_storage = await restored.open_storage();
    expect(await empty_storage.conversation(conversation.id, BACKGROUND_CONTEXT)).toBeUndefined();
    expect(await reopened.get_all_meta(copy)).toMatchObject({ probe: "测试" });
  } finally {
    await restored.close();
    await reopened.close();
  }
});

it("关闭失败区分提交与只读，拒绝无效激活指针，新建清空无主 SDK 表", async () => {
  const file = create_temp_file("lg-agent-guards-");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file, (w) => w.set_meta(file, "probe", "测试"));
  const store = database.open_agent_store(file);
  try {
    vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close failed");
    });
    await expect(store.create("old-chat")).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true },
    });
    expect((await store.read())?.id).toBe("old-chat");

    const storage = await store.open_storage();
    const sdk = await Harness.open(
      storage,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const old_conv = await sdk.root(BACKGROUND_CONTEXT);
    // 直接调用 SDK，确保文档事务自身选择读批次，不依赖调用方额外包裹。
    const doc = await storage.findDocument(
      {
        scope: { kind: "conversation", conversationId: old_conv.id },
        kind: LiveDoc.definition.kind,
      },
      "current",
      BACKGROUND_CONTEXT,
    );
    const exec = vi.spyOn(Database.prototype, "exec");
    await storage.document(doc!.id, "current", BACKGROUND_CONTEXT);
    expect(
      exec.mock.calls.some(([sql]) => /journal_mode\s*=\s*WAL|BEGIN IMMEDIATE/i.test(sql)),
    ).toBe(false);
    exec.mockRestore();

    vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
      throw new Error("read close failed");
    });
    await expect(storage.document(doc!.id, "current", BACKGROUND_CONTEXT)).rejects.toMatchObject({
      code: "runtime.internal_invariant",
    });
    await sdk.close(BACKGROUND_CONTEXT);

    for (const id of [null, 1, "", "missing"]) {
      await database.transaction(file, (w) => w.set_meta(file, ACTIVE_AGENT_CHAT_KEY, id));
      await expect(store.read()).rejects.toMatchObject({ code: "file.invalid_structure" });
    }

    {
      using db = new Database(file);
      db.exec("CREATE TABLE future_sdk_table (id INTEGER PRIMARY KEY)");
      db.prepare("DELETE FROM meta WHERE key = ?").run(ACTIVE_AGENT_CHAT_KEY);
    }
    const fresh = await store.create("new-chat");
    expect(await store.read()).toEqual(fresh.record);
    expect(await fresh.storage.conversation(old_conv.id, BACKGROUND_CONTEXT)).toBeUndefined();
    {
      using db = new Database(file, { readOnly: true });
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'future_sdk_table'").get(),
      ).toBeUndefined();
      expect(db.prepare("SELECT id FROM agent_chats").all()).toEqual([{ id: "new-chat" }]);
    }
    expect(await database.get_all_meta(file)).toMatchObject({ probe: "测试" });
  } finally {
    await store.close();
    await database.close();
  }
  expect(fs.existsSync(file + "-wal")).toBe(false);
});

it("工程打开时迁移 SQLite v2 索引并保留文档与对话历史", async () => {
  const file = create_temp_file("lg-agent-sqlite-v2-");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file);
  const store = database.open_agent_store(file);
  const state = defineDocFamily<{ text: string }, null>({
    kind: "test.migration",
    version: 1,
    scope: "session",
    family: true,
    checkpointWhen: () => false,
    initial: () => ({ text: "" }),
  });
  const provider = fauxProvider();
  provider.setResponses([fauxAssistantMessage("旧版回答")]);
  const model = provider.getModel();
  const models = createModels();
  models.setProvider(provider.provider);
  const options = { models, registry: createRegistry() };
  try {
    const original = await Harness.open(await store.open_storage(), options, BACKGROUND_CONTEXT);
    let conversation_id!: Awaited<ReturnType<typeof original.root>>["id"];
    try {
      const conv = await original.root(BACKGROUND_CONTEXT, {
        agent: { model: { provider: model.provider, modelId: model.id } },
        init: async (tx) => {
          (await tx.doc(state, "-t75szF5", null)).text = "旧版文档";
        },
      });
      conversation_id = conv.id;
      await conv.submit(
        { type: "input", content: "旧版问题", requestId: "old-req" },
        BACKGROUND_CONTEXT,
      );
      await conv.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await original.close(BACKGROUND_CONTEXT);
    }

    {
      using db = new Database(file);
      db.exec(`
        UPDATE tasks SET kind = json_quote(kind);
        UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL;
        UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value);
        UPDATE durable_schema SET version = 2;
      `);
    }

    const storage = await store.open_storage();
    const restored = await Harness.open(storage, options, BACKGROUND_CONTEXT);
    try {
      const conv = await restored.conversation(conversation_id, BACKGROUND_CONTEXT);
      expect(await restored.snapshot(state, "-t75szF5", BACKGROUND_CONTEXT)).toEqual({
        text: "旧版文档",
      });
      expect((await conv?.context(BACKGROUND_CONTEXT))?.messages).toMatchObject([
        { role: "user", content: "旧版问题" },
        { role: "assistant", content: [{ type: "text", text: "旧版回答" }] },
      ]);
      expect(
        await storage.submissionByRequest(conversation_id, "old-req", BACKGROUND_CONTEXT),
      ).toMatchObject({
        status: "done",
      });
      expect(
        (await storage.scanTasks({ kind: "pi.generation" }, 10, undefined, BACKGROUND_CONTEXT))
          .items,
      ).toEqual([
        expect.objectContaining({ conversationId: conversation_id, kind: "pi.generation" }),
      ]);
      using db = new Database(file, { readOnly: true });
      expect(db.prepare("SELECT version FROM durable_schema").get()).toMatchObject({ version: 3 });
    } finally {
      await restored.close(BACKGROUND_CONTEXT);
    }
  } finally {
    await store.close();
    await database.close();
  }
});
