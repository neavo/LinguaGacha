import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { AppError } from "../../shared/error";
import { JsonTool } from "../../shared/utils/json-tool";
import * as migrations from "../migration/database-migrations";
import { PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY } from "../migration/database-migrations";
import { ProjectDataReader } from "../project/project-data-reader";
import { ProjectDatabase, type ProjectDatabaseAccess } from "./database-operations";
import * as preview from "./project-preview";
import { bundle_electron_modules, run_electron_node } from "../../test/electron-fixture";

let temp_dir = "";
let cleanup_databases: ProjectDatabase[] = [];

const project_path = (name: string) => path.join(temp_dir, name);
const has_sidecar = (lg_path: string) =>
  [`${lg_path}-wal`, `${lg_path}-shm`].some((p) => fs.existsSync(p));
const read_project_data = (lg_path: string) =>
  ["", "-wal"].map((s) => (fs.existsSync(lg_path + s) ? fs.readFileSync(lg_path + s) : null));
const read_auto_vacuum = (lg_path: string) => {
  using db = new Database(lg_path);
  return Number(db.prepare("PRAGMA auto_vacuum").get()?.["auto_vacuum"] ?? 0);
};

function create_database(native_fs?: NativeFs): ProjectDatabase {
  const database = new ProjectDatabase("1.0.0", native_fs);
  cleanup_databases.push(database);
  return database;
}

async function create_project(name: string) {
  const database = create_database();
  const lg_path = project_path(`${name}.lg`);
  await database.create_project(lg_path, (w) => w.set_meta(lg_path, "probe", name));
  return { database, lg_path };
}

async function read_meta(
  database: ProjectDatabase,
  lg_path: string,
  key: string,
  fallback: unknown,
) {
  return ((await database.get_all_meta(lg_path)) as Record<string, unknown>)[key] ?? fallback;
}

function create_crashed_project(lg_path: string, name: string): string {
  const crashed = project_path(name);
  using holder = new Database(lg_path);
  holder.exec("PRAGMA wal_autocheckpoint=0");
  holder.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("wal_probe", '"wal"');
  fs.copyFileSync(lg_path, crashed);
  fs.copyFileSync(`${lg_path}-wal`, `${crashed}-wal`);
  return crashed;
}

function create_legacy_project(lg_path: string, name: string): void {
  using db = new Database(lg_path);
  db.exec(
    "PRAGMA auto_vacuum=NONE; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  );
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
    "probe",
    JsonTool.stringifyStrict(name),
  );
}

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-database-"));
  cleanup_databases = [];
});

afterEach(async () => {
  for (const db of cleanup_databases.splice(0)) await db.close();
  vi.restoreAllMocks();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

it("真实 Electron 的预览和高版本确认等待保持单文件及原始字节", async () => {
  await bundle_electron_modules({
    entry: path.resolve("src/backend/database/database-operations.ts"),
    outDir: path.join(temp_dir, "bundle"),
    fileName: "database.mjs",
    external: [/^node:/u],
  });
  const entry = path.join(temp_dir, "probe.mjs");
  fs.writeFileSync(
    entry,
    `import assert from 'node:assert/strict'; import fs from 'node:fs';
import { ProjectDatabase } from ${JSON.stringify(pathToFileURL(path.join(temp_dir, "bundle/database.mjs")).href)};
const file = ${JSON.stringify(path.join(temp_dir, "electron.lg"))}; const database = new ProjectDatabase('1.0.0');
try {
  await database.create_project(file); await database.transaction(file, w => w.set_meta(file, 'target_app_version', '2.0.0'));
  const original = fs.readFileSync(file);
  const check = () => { assert.deepEqual(fs.readFileSync(file), original); assert.equal(fs.existsSync(file + '-wal'), false); assert.equal(fs.existsSync(file + '-shm'), false); };
  await database.read_project_preview(file); check();
  await assert.rejects(database.prepare(file), { code: 'project.newer_app_version' }); check();
  console.log('project-query-ok');
} finally { await database.close(); }`,
  );
  const result = await run_electron_node([entry], { allowDeployed: false });
  expect(result.stdout).toContain("project-query-ok");
});

describe("ProjectDatabase", () => {
  it("查询批次禁止写 SQL，高版本确认与无效版本修正保持单文件边界，缺失文件不创建", async () => {
    const { database, lg_path } = await create_project("query-version");
    await database.transaction(lg_path, (w) =>
      w.set_meta(lg_path, "target_app_version", "02.001.0"),
    );
    {
      using db = new Database(lg_path);
      db.exec("ALTER TABLE assets DROP COLUMN sort_order");
    }
    const before = fs.readFileSync(lg_path);

    let handle: Database | undefined;
    vi.spyOn(preview, "read_project_preview").mockImplementationOnce((db) => {
      handle = db;
      db.exec("DELETE FROM meta");
      throw new Error("write allowed");
    });
    await expect(database.read_project_preview(lg_path)).rejects.toMatchObject({
      cause: expect.objectContaining({ errcode: 8 }),
    });
    expect(handle?.isOpen).toBe(false);
    expect(fs.readFileSync(lg_path)).toEqual(before);

    for (const confirm of [undefined, true, "02.001.0", "2.0.0"]) {
      await expect(database.prepare(lg_path, confirm)).rejects.toMatchObject({
        code: "project.newer_app_version",
        public_details: { target_app_version: "2.1.0", current_app_version: "1.0.0" },
      });
      expect(fs.readFileSync(lg_path)).toEqual(before);
      expect(has_sidecar(lg_path)).toBe(false);
    }
    await database.prepare(lg_path, "2.1.0");
    expect(await read_meta(database, lg_path, "target_app_version", "")).toBe("02.001.0");
    await database.transaction(lg_path, (w) => w.set_meta(lg_path, "target_app_version", "2.2.0"));
    await expect(database.prepare(lg_path, "2.1.0")).rejects.toMatchObject({
      code: "project.newer_app_version",
      public_details: { target_app_version: "2.2.0" },
    });

    {
      using db = new Database(lg_path);
      db.exec("UPDATE meta SET value = 'invalid-json' WHERE key = 'target_app_version'");
    }
    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "target_app_version", "")).toBe("1.0.0");

    const missing_dir = project_path("missing-dir");
    const missing = path.join(missing_dir, "missing.lg");
    await expect(database.prepare(missing)).rejects.toMatchObject({
      code: "project.not_found",
      public_details: { filename: "missing.lg" },
    });
    await expect(database.read_project_preview(missing)).rejects.toMatchObject({
      code: "project.not_found",
    });
    await expect(
      database.transaction(missing, (writer) => writer.set_meta(missing, "probe", "nope")),
    ).rejects.toMatchObject({
      code: "project.not_found",
      public_details: { filename: "missing.lg" },
    });
    const missing_store = database.open_agent_store(missing);
    await expect(missing_store.read()).rejects.toMatchObject({
      code: "project.not_found",
      public_details: { filename: "missing.lg" },
    });
    await missing_store.close();
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.existsSync(missing_dir)).toBe(false);
  });

  it("作用域按期释放连接且不留 WAL，排队读取等待事务提交，失效句柄与回滚异常均受控", async () => {
    const { database, lg_path } = await create_project("scope-tx");
    const read_path =
      process.platform === "win32" ? path.join(path.dirname(lg_path), "SCOPE-TX.lg") : lg_path;

    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let escaped_writer: ProjectDatabaseAccess | undefined;
    const tx = database.transaction(lg_path, async (writer) => {
      escaped_writer = writer;
      writer.set_meta(read_path, "value", 42);
      entered.resolve();
      await finish.promise;
    });
    await entered.promise;
    let read_done = false;
    let preview_done = false;
    const queued_read = database.get_all_meta(read_path).then((m) => ((read_done = true), m));
    const queued_preview = database
      .read_project_preview(read_path)
      .then((p) => ((preview_done = true), p));
    await Promise.resolve();
    expect([read_done, preview_done, has_sidecar(lg_path)]).toEqual([false, false, true]);
    finish.resolve();
    await tx;
    expect(await queued_read).toHaveProperty("value", 42);
    expect((await queued_preview).file_paths).toEqual([]);
    expect(() => escaped_writer!.get_all_meta(lg_path)).toThrow();
    expect(has_sidecar(lg_path)).toBe(false);

    // 作用域保留主异常、关闭异常及已提交恢复信息，关闭失败后可重试收尾
    const committed = new AppError("data.committed_sync_failed", {
      public_details: {
        committed: true,
        action: "reload_project",
        section_revisions: { items: 7 },
      },
    });
    const close_err = new Error("close failed");
    vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
      throw close_err;
    });
    await expect(
      database.read(lg_path, () => {
        throw committed;
      }),
    ).rejects.toMatchObject({
      code: committed.code,
      public_details: committed.public_details,
      cause: { errors: [committed, expect.objectContaining({ cause: close_err })] },
    });
    await database.close();
    expect(has_sidecar(lg_path)).toBe(false);

    // 事务失败回滚；回滚自身也失败时聚合双异常并关闭失效连接
    await expect(
      database.transaction(lg_path, (w) => {
        w.set_meta(lg_path, "rolled", "1");
        throw new Error("rollback");
      }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "rollback" }),
    });
    expect(await read_meta(database, lg_path, "rolled", "missing")).toBe("missing");

    const orig_exec = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql) {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
      return orig_exec.call(this, sql);
    });
    await expect(
      database.transaction(lg_path, (w) => {
        w.set_meta(lg_path, "rolled", "2");
        throw new Error("write failed");
      }),
    ).rejects.toHaveProperty("cause.errors", [
      expect.objectContaining({ message: "write failed" }),
      expect.objectContaining({ message: "rollback failed" }),
    ]);
    expect(has_sidecar(lg_path)).toBe(false);
    expect(await read_meta(database, lg_path, "rolled", "missing")).toBe("missing");
  });

  it("新建与初始化按失败阶段清理、保留已提交结果或聚合双异常", async () => {
    const database = create_database();
    const existing = project_path("existing.lg");
    fs.writeFileSync(existing, "keep");
    await expect(database.create_project(existing)).rejects.toMatchObject({
      code: "project.already_exists",
    });
    expect(fs.readFileSync(existing, "utf8")).toBe("keep");

    const failed_wal = project_path("failed-wal.lg");
    const orig_exec = Database.prototype.exec;
    const wal_spy = vi.spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      sql,
    ) {
      if (sql === "PRAGMA journal_mode=WAL")
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      return orig_exec.call(this, sql);
    });
    await expect(database.create_project(failed_wal)).rejects.toMatchObject({
      code: "database.busy",
    });
    expect(fs.existsSync(failed_wal)).toBe(false);
    wal_spy.mockRestore();

    await expect(
      database.create_project(failed_wal, (w) => {
        w.set_meta(failed_wal, "target_language", "ZH");
        throw new Error("init rollback");
      }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "init rollback" }),
    });
    expect(fs.existsSync(failed_wal)).toBe(false);

    const committed = project_path("committed.lg");
    const close_spy = vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close failed");
    });
    await expect(
      database.create_project(committed, (w) => w.set_meta(committed, "probe", "committed")),
    ).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true, action: "reload_project" },
    });
    close_spy.mockRestore();
    await database.close();
    expect(await read_meta(database, committed, "probe", "")).toBe("committed");

    const native_fs = new NativeFs();
    const clean_db = create_database(native_fs);
    const cleanup_target = project_path("cleanup-failed.lg");
    vi.spyOn(native_fs, "unlink").mockImplementationOnce(() => {
      throw new Error("remove failed");
    });
    await expect(
      clean_db.create_project(cleanup_target, () => {
        throw new Error("initialize failed");
      }),
    ).rejects.toHaveProperty("cause.errors", [
      expect.objectContaining({ cause: expect.objectContaining({ message: "initialize failed" }) }),
      expect.objectContaining({ cause: expect.objectContaining({ message: "remove failed" }) }),
    ]);
    expect(fs.existsSync(cleanup_target)).toBe(true);

    const open_failed = project_path("open-failed.lg");
    fs.writeFileSync(open_failed, "");
    const mig_err = new Error("migration failed");
    let conn_close: MockInstance | null = null;
    vi.spyOn(migrations, "run_project_database_migrations").mockImplementationOnce((db) => {
      conn_close = vi.spyOn(db, "close");
      throw mig_err;
    });
    await expect(database.prepare(open_failed)).rejects.toMatchObject({
      cause: mig_err,
      diagnostic_context: expect.objectContaining({ operation: "migration" }),
    });
    expect(conn_close).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "真实进程持锁：持续占用=%s",
    async (persistent) => {
      const target = project_path("locked.lg");
      const child = spawn(
        process.execPath,
        [
          "--input-type=commonjs",
          "-e",
          `const { Database } = require('node:sqlite'); const db = new Database(process.argv[1]);
db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
process.on('message', (delay) => { setTimeout(() => { db.exec('COMMIT'); db.close(); process.disconnect(); }, delay); process.send('armed'); });
process.send('locked');`,
          target,
        ],
        { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true },
      );
      const exited = once(child, "exit");
      try {
        await once(child, "message");
        if (!persistent) {
          const armed = once(child, "message");
          child.send(300);
          await armed;
        }
        const database = create_database();
        if (persistent) {
          await expect(database.prepare(target)).rejects.toMatchObject({
            code: "database.busy",
            severity: "warning",
            diagnostic_context: expect.objectContaining({ operation: "query", sqlite_code: 5 }),
          });
          child.send(0);
        } else {
          await database.prepare(target);
        }
        await exited;
        await database.prepare(target);
        await database.transaction(target, (w) => w.set_meta(target, "probe", "available"));
        expect(await read_meta(database, target, "probe", "")).toBe("available");
      } finally {
        if (child.exitCode === null) child.kill();
        await exited;
      }
    },
    15000,
  );

  it("新库启用 FULL 回收与迁移登记；历史库首次打开回收空闲页、VACUUM 失败降级并补写规则身份", async () => {
    const database = create_database();
    const fresh = project_path("fresh.lg");
    const sql_spy = vi.spyOn(Database.prototype, "exec");
    await database.create_project(fresh);
    expect(read_auto_vacuum(fresh)).toBe(1);
    expect(sql_spy).not.toHaveBeenCalledWith("VACUUM");
    sql_spy.mockRestore();

    const key = PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY;
    using upgraded = new Database(":memory:");
    migrations.run_project_database_migrations(upgraded, "1.0.0");
    const expected_ids = JSON.parse(
      String(upgraded.prepare("SELECT value FROM meta WHERE key = ?").get(key)!.value),
    ) as string[];
    expect(await read_meta(database, fresh, key, null)).toEqual(expected_ids);

    const legacy = project_path("legacy.lg");
    create_legacy_project(legacy, "legacy-ok");
    {
      using db = new Database(legacy);
      db.exec("CREATE TABLE retired (data BLOB NOT NULL)");
      db.prepare("INSERT INTO retired VALUES (?)").run(Buffer.alloc(2 * 1024 * 1024, 0x41));
      db.exec("DELETE FROM retired");
    }
    const size_before = fs.statSync(legacy).size;
    await database.prepare(legacy);
    expect(await read_meta(database, legacy, "probe", "")).toBe("legacy-ok");
    expect(read_auto_vacuum(legacy)).toBe(1);
    expect(fs.statSync(legacy).size).toBeLessThan(size_before);

    const deferred = project_path("deferred.lg");
    create_legacy_project(deferred, "deferred-ok");
    const orig_exec = Database.prototype.exec;
    const vac_spy = vi.spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      sql,
    ) {
      if (sql === "VACUUM") throw new Error("vacuum unavailable");
      return orig_exec.call(this, sql);
    });
    await database.prepare(deferred);
    expect(await read_meta(database, deferred, "probe", "")).toBe("deferred-ok");
    expect(read_auto_vacuum(deferred)).toBe(0);
    vac_spy.mockRestore();

    await database.transaction(fresh, (w) =>
      w.set_rules(fresh, "glossary", [{ src: "缺失身份", dst: "译文" }]),
    );
    await database.close_project(fresh);
    {
      using db = new Database(fresh);
      db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
        JsonTool.stringifyStrict(expected_ids.filter((id) => id !== "quality-rule-entry-identity")),
        key,
      );
    }
    await database.prepare(fresh);
    const quality = await database.read(fresh, (reader) => {
      const dr = new ProjectDataReader(reader);
      return dr.build_quality_block(fresh, dr.get_all_meta(fresh));
    });
    expect(quality.glossary.entries).toHaveLength(1);
    expect(await database.get_rules(fresh, "glossary")).toEqual([
      { entry_id: expect.any(String), src: "缺失身份", dst: "译文" },
    ]);
  });

  it("快照、重命名与跨卷移动保留遗留 WAL，失败清理副本且预检区分副文件", async () => {
    const { database, lg_path } = await create_project("fs-ops");
    const crashed = create_crashed_project(lg_path, "crashed.lg");
    const crashed_bytes = read_project_data(crashed);

    await database.export_snapshot(crashed, project_path("crashed-copy.lg"));
    expect(read_project_data(crashed)).toEqual(crashed_bytes);
    expect(await read_meta(database, project_path("crashed-copy.lg"), "wal_probe", null)).toBe(
      "wal",
    );
    const missing_out = project_path("missing-out.lg");
    await expect(
      database.export_snapshot(project_path("missing.lg"), missing_out),
    ).rejects.toMatchObject({ code: "project.not_found" });
    expect(fs.existsSync(missing_out)).toBe(false);

    for (const suffix of ["-wal", "-shm"]) {
      const target = project_path(`occ${suffix}.lg`);
      fs.writeFileSync(target + suffix, "occupied");
      expect(() => database.check_rename_project_target(lg_path, target)).toThrow(
        expect.objectContaining({ code: "project.already_exists" }),
      );
    }
    const renamed = project_path("renamed.lg");
    await database.move_project_file(crashed, renamed);
    expect(await read_meta(database, renamed, "wal_probe", null)).toBe("wal");
    expect(fs.existsSync(crashed)).toBe(false);
    expect(has_sidecar(crashed)).toBe(false);

    const native = new NativeFs();
    const orig_rename = native.rename.bind(native);
    const orig_unlink = native.unlink.bind(native);
    const exdev_target = project_path("exdev-target.lg");
    vi.spyOn(native, "rename").mockImplementation((src, dst) => {
      if (src === renamed && dst === exdev_target)
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      orig_rename(src, dst);
    });
    const unlink_spy = vi.spyOn(native, "unlink").mockImplementation((target, opts) => {
      if (target === renamed) throw new Error("source locked");
      orig_unlink(target, opts);
    });
    const exdev_db = create_database(native);
    await expect(exdev_db.move_project_file(renamed, exdev_target)).rejects.toMatchObject({
      code: "file.io_failed",
    });
    expect(fs.existsSync(renamed)).toBe(true);
    expect(fs.existsSync(exdev_target)).toBe(false);

    unlink_spy.mockRestore();
    await exdev_db.move_project_file(renamed, exdev_target);
    expect(fs.existsSync(renamed)).toBe(false);
    expect(await read_meta(exdev_db, exdev_target, "wal_probe", null)).toBe("wal");
  });

  it("替换失败原样归位含 WAL，成功后不重放旧 WAL，备份清理失败仍报告已提交", async () => {
    const { lg_path } = await create_project("replace-old");
    const target_path = create_crashed_project(lg_path, "replace-target.lg");
    const target_bytes = read_project_data(target_path);
    const { database: next_db, lg_path: next_path } = await create_project("replace-next");
    await next_db.transaction(next_path, (w) => w.set_meta(next_path, "replace_probe", "next"));

    const native = new NativeFs();
    const orig_rename = native.rename.bind(native);
    const rename_spy = vi.spyOn(native, "rename").mockImplementation((src, dst) => {
      if (src === next_path) throw new Error("target locked");
      orig_rename(src, dst);
    });
    const db = create_database(native);

    await expect(db.replace_project_file(next_path, target_path)).rejects.toThrow();
    expect(read_project_data(target_path)).toEqual(target_bytes);

    rename_spy.mockRestore();
    await db.replace_project_file(next_path, target_path);
    expect(await read_meta(db, target_path, "replace_probe", null)).toBe("next");
    expect(await read_meta(db, target_path, "wal_probe", null)).toBeNull();

    const { lg_path: newest } = await create_project("replace-newest");
    vi.spyOn(native, "unlink").mockImplementation(() => {
      throw new Error("backup locked");
    });
    await expect(db.replace_project_file(newest, target_path)).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true },
    });
    expect(await read_meta(db, target_path, "probe", null)).toBe("replace-newest");
  });
});
