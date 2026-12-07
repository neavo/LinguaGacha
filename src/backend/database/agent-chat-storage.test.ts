import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import { Database } from "node:sqlite";
import { ACTIVE_AGENT_CHAT_KEY } from "./agent-chat-storage";
import os from "node:os";
import path from "node:path";
import { Harness, createRegistry, defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ProjectDatabase } from "./database-operations";
import { uploaded_file } from "../../test/agent-upload-fixture";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it("读取批次中的写入已提交后关闭失败，保留已提交错误", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-close-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file);
  const store = database.open_agent_store(file);
  const failure = new Error("close failed");
  vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
    throw failure;
  });
  await expect(store.read_batch(() => store.create("test0001"))).rejects.toMatchObject({
    code: "data.committed_sync_failed",
    public_details: { committed: true },
  });
  expect((await store.read())?.id).toBe("test0001");
  await store.close();
  await database.close();
  expect(fs.existsSync(file + "-wal")).toBe(false);
});

it("SDK 与工程并发提交，复制 lg 能恢复对话，重置只清除对话数据", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-db-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const copy = path.join(root, "copy.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file, (writer) => writer.set_meta(file, "probe", "测试"));
  const store = database.open_agent_store(file);
  await store.create("-t75szF5");
  const state = defineDoc({
    kind: "test.counter",
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ count: 0 }),
  });
  const sdk_options = { models: createModels(), registry: createRegistry() };
  const harness = await Harness.open(await store.open_storage(), sdk_options, BACKGROUND_CONTEXT);
  const conversation = await harness.root(BACKGROUND_CONTEXT);
  try {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transaction = NodeSqliteDatabase.prototype.transaction;
    // 在真实 SDK SQL 事务内暂停，确保工程写入与回滚实际交错。
    vi.spyOn(NodeSqliteDatabase.prototype, "transaction").mockImplementationOnce(function <T>(
      this: NodeSqliteDatabase,
      callback: (tx: SqliteExecutor) => Promise<T>,
    ): Promise<T> {
      return transaction.call(this, async (tx) => {
        await callback(tx);
        entered.resolve();
        await release.promise;
        throw new Error("SDK rollback");
      }) as Promise<T>;
    });
    const sdk_write = store.save_upload("-t75szF5", uploaded_file("rolled-back"));
    const rejected = expect(sdk_write).rejects.toThrow("SDK rollback");
    await entered.promise;
    const metadata_write = database.transaction(file, (writer) =>
      writer.set_meta(file, "test_marker", 123),
    );
    let read_finished = false;
    const queued_read = database.get_all_meta(file).then((meta) => {
      read_finished = true;
      return meta;
    });
    let preview_finished = false;
    const preview = database.read_project_preview(file).then((result) => {
      preview_finished = true;
      return result;
    });
    await Promise.resolve();
    expect(preview_finished).toBe(false);
    expect(read_finished).toBe(false);
    release.resolve();
    await rejected;
    await metadata_write;
    expect((await preview).file_paths).toEqual([]);
    expect(await queued_read).not.toHaveProperty("rolled_back");
    expect(await database.get_all_meta(file)).toHaveProperty("test_marker", 123);
    expect((await store.read())?.data.uploads).toEqual([]);
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) =>
        Promise.all([
          harness.commit(async (tx) => {
            (await tx.doc(state)).count++;
            await tx.appendEntry(conversation.id, { kind: "test.entry", data: i });
          }, BACKGROUND_CONTEXT),
          database.transaction(file, (database) => database.set_meta(file, "progress", i)),
          store.save_upload("-t75szF5", uploaded_file(String(i))),
        ]),
      ),
    );
    await expect(
      database.transaction(file, (database) => {
        database.set_meta(file, "rolled_back", true);
        throw new Error("reject");
      }),
    ).rejects.toThrow();
    expect(await database.get_all_meta(file)).not.toHaveProperty("rolled_back");
    expect((await store.read())?.data.uploads).toHaveLength(10);
    expect(await harness.snapshot(state, BACKGROUND_CONTEXT)).toEqual({ count: 10 });
    expect(fs.existsSync(file + "-wal")).toBe(false);
    expect(fs.existsSync(file + "-shm")).toBe(false);
    fs.copyFileSync(file, copy);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await store.close();
    await database.close();
  }
  const reopened = new ProjectDatabase("1.0.0");
  const restored = reopened.open_agent_store(copy);
  const sdk = await Harness.open(await restored.open_storage(), sdk_options, BACKGROUND_CONTEXT);
  expect((await restored.read())?.id).toBe("-t75szF5");
  expect(await sdk.snapshot(state, BACKGROUND_CONTEXT)).toEqual({ count: 10 });
  await sdk.close(BACKGROUND_CONTEXT);
  await restored.reset();
  expect(await restored.read()).toBeNull();
  const empty_storage = await restored.open_storage();
  expect(await empty_storage.conversation(conversation.id, BACKGROUND_CONTEXT)).toBeUndefined();
  const reset_sdk = await Harness.open(empty_storage, sdk_options, BACKGROUND_CONTEXT);
  try {
    expect(await reset_sdk.snapshot(state, BACKGROUND_CONTEXT)).toBeUndefined();
  } finally {
    await reset_sdk.close(BACKGROUND_CONTEXT);
  }
  expect(await reopened.get_all_meta(copy)).toMatchObject({ probe: "测试" });
  await restored.close();
  await reopened.close();
});

it("读取工程时拒绝无效激活指针和缺失登记", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-invalid-id-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file);
  const store = database.open_agent_store(file);
  try {
    await store.create("-t75szF5");
    for (const id of [null, 1, "", "missing"]) {
      await database.transaction(file, (writer) =>
        writer.set_meta(file, ACTIVE_AGENT_CHAT_KEY, id),
      );
      await expect(store.read()).rejects.toMatchObject({ code: "file.invalid_structure" });
    }
  } finally {
    await store.close();
    await database.close();
  }
});

it("工程打开时迁移 SQLite v2 索引并保留文档与对话历史", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-sqlite-v2-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file);
  const store = database.open_agent_store(file);
  const chat_id = "-t75szF5";
  const request_id = "old-request";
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
  const context = BACKGROUND_CONTEXT;
  try {
    const original = await Harness.open(await store.open_storage(), options, context);
    let conversation_id;
    try {
      const conversation = await original.root(context, {
        agent: { model: { provider: model.provider, modelId: model.id } },
        init: async (tx) => {
          (await tx.doc(state, chat_id, null)).text = "旧版文档";
        },
      });
      conversation_id = conversation.id;
      await conversation.submit(
        { type: "input", content: "旧版问题", requestId: request_id },
        context,
      );
      await conversation.waitForIdle(context);
    } finally {
      await original.close(context);
    }

    {
      using db = new Database(file);
      // v2 与 v3 的表结构相同。恢复 v2 对索引列的 JSON 编码，保留 Harness 实际生成的记录。
      db.exec(`
        UPDATE tasks SET kind = json_quote(kind);
        UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL;
        UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value);
        UPDATE durable_schema SET version = 2;
      `);
    }

    const storage = await store.open_storage();
    const restored = await Harness.open(storage, options, context);
    try {
      const conversation = await restored.conversation(conversation_id, context);
      expect(await restored.snapshot(state, chat_id, context)).toEqual({ text: "旧版文档" });
      expect((await conversation?.context(context))?.messages).toMatchObject([
        { role: "user", content: "旧版问题" },
        { role: "assistant", content: [{ type: "text", text: "旧版回答" }] },
      ]);
      expect(await storage.submissionByRequest(conversation_id, request_id, context)).toMatchObject(
        {
          status: "done",
        },
      );
      expect(
        (await storage.scanTasks({ kind: "pi.generation" }, 10, undefined, context)).items,
      ).toEqual([
        expect.objectContaining({ conversationId: conversation_id, kind: "pi.generation" }),
      ]);
      using db = new Database(file, { readOnly: true });
      expect(db.prepare("SELECT version FROM durable_schema").get()).toMatchObject({ version: 3 });
    } finally {
      await restored.close(context);
    }
  } finally {
    await store.close();
    await database.close();
  }
});

it("创建新对话时清空无主 SDK 表和旧登记并保留工程元数据", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-create-clean-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file, (writer) => writer.set_meta(file, "probe", "测试"));
  const store = database.open_agent_store(file);
  try {
    await store.create("old-chat");
    const sdk = await Harness.open(
      await store.open_storage(),
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const conversation = await sdk.root(BACKGROUND_CONTEXT);
    await sdk.close(BACKGROUND_CONTEXT);

    {
      using db = new Database(file);
      db.prepare("DELETE FROM meta WHERE key = ?").run(ACTIVE_AGENT_CHAT_KEY);
    }

    await store.create("new-chat");
    expect((await store.read())?.id).toBe("new-chat");
    {
      using db = new Database(file, { readOnly: true });
      expect(db.prepare("SELECT id FROM agent_chats").all()).toEqual([{ id: "new-chat" }]);
    }
    const storage = await store.open_storage();
    expect(await storage.conversation(conversation.id, BACKGROUND_CONTEXT)).toBeUndefined();
    expect(await database.get_all_meta(file)).toMatchObject({ probe: "测试" });
  } finally {
    await store.close();
    await database.close();
  }
});
