import fs from "node:fs";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { once } from "node:events";
import { NativeFs } from "../../native/native-fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { AppError } from "../../shared/error";
import { JsonTool } from "../../shared/utils/json-tool";
import * as preview from "./project-preview";
import * as migrations from "../migration/database-migrations";
import { PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY } from "../migration/database-migrations";
import { ProjectDataReader } from "../project/project-data-reader";
import { ProjectDatabase, type ProjectDatabaseAccess } from "./database-operations";

let temp_dir = "";
let cleanup_databases: ProjectDatabase[] = [];

/** 将测试工程限制在本例临时目录。 */
function project_path(name: string): string {
  return path.join(temp_dir, name);
}

/** 登记真实连接，由 afterEach 先关闭再删除临时目录。 */
function create_database(): ProjectDatabase {
  const database = new ProjectDatabase("1.0.0");
  cleanup_databases.push(database);
  return database;
}

/** 创建真实工程并登记连接清理。 */
async function create_database_project(
  name: string,
): Promise<{ database: ProjectDatabase; lg_path: string }> {
  const database = create_database();
  const lg_path = project_path(`${name}.lg`);
  await database.create_project(lg_path, (writer) => writer.set_meta(lg_path, "probe", name));
  return { database, lg_path };
}

/** 从公开读取结果取得指定 meta，保持数据库序列化边界。 */
async function read_meta(
  database: ProjectDatabase,
  project_path: string,
  key: string,
  default_value: unknown,
): Promise<unknown> {
  return (
    ((await database.get_all_meta(project_path)) as Record<string, unknown>)[key] ?? default_value
  );
}

/** 观察 SQLite 是否仍保留 WAL 侧文件。 */
function has_project_sidecar(lg_path: string): boolean {
  return [`${lg_path}-wal`, `${lg_path}-shm`].some((sidecar_path) => fs.existsSync(sidecar_path));
}

/** 复制持有未检查点 WAL 的工程，模拟异常退出后遗留的主文件与 WAL，返回副本路径。 */
function create_crashed_project(lg_path: string, name: string): string {
  const crashed_path = project_path(name);
  using holder = new Database(lg_path); // 保持连接，阻止检查点合并 WAL。
  holder.exec("PRAGMA wal_autocheckpoint=0");
  holder.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("wal_probe", '"wal"');
  fs.copyFileSync(lg_path, crashed_path);
  fs.copyFileSync(`${lg_path}-wal`, `${crashed_path}-wal`);
  return crashed_path;
}

/** 读取承载已提交数据的主文件与 WAL，缺失记为 null。`-shm` 只是可重建的索引，不参与比较。 */
function read_project_data(lg_path: string): Array<Buffer | null> {
  return ["", "-wal"].map((suffix) =>
    fs.existsSync(lg_path + suffix) ? fs.readFileSync(lg_path + suffix) : null,
  );
}

/** 读取 SQLite 文件头中的自动回收模式，直接观察 .lg 物理契约。 */
function read_auto_vacuum_mode(lg_path: string): number {
  using db = new Database(lg_path);
  const row = db.prepare("PRAGMA auto_vacuum").get();
  return Number(row?.["auto_vacuum"] ?? 0);
}

/** 构造使用旧物理模式的最小工程，供首次打开场景验证真实转换。 */
function create_legacy_project(lg_path: string, name: string): void {
  using db = new Database(lg_path);
  db.exec(`
    PRAGMA auto_vacuum=NONE;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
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
  for (const database of cleanup_databases.splice(0)) {
    await database.close();
  }
  vi.restoreAllMocks();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

it("真实 Electron 的预览和高版本确认等待保持单文件及原始字节", async () => {
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: path.join(temp_dir, "bundle"),
      lib: {
        entry: path.resolve("src/backend/database/database-operations.ts"),
        formats: ["es"],
        fileName: () => "database.mjs",
      },
      rolldownOptions: { external: [/^node:/u], platform: "node" },
      minify: false,
    },
  });
  const entry = path.join(temp_dir, "probe.mjs");
  fs.writeFileSync(
    entry,
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { ProjectDatabase } from ${JSON.stringify(pathToFileURL(path.join(temp_dir, "bundle/database.mjs")).href)};
    const file = ${JSON.stringify(path.join(temp_dir, "electron.lg"))};
    const database = new ProjectDatabase('1.0.0');
    try {
      await database.create_project(file);
      await database.transaction(file, writer => writer.set_meta(file, 'target_app_version', '2.0.0'));
      const original = fs.readFileSync(file);
      const check = () => {
        assert.deepEqual(fs.readFileSync(file), original);
        assert.equal(fs.existsSync(file + '-wal'), false);
        assert.equal(fs.existsSync(file + '-shm'), false);
      };
      await database.read_project_preview(file);
      check();
      await assert.rejects(database.prepare(file), {code: 'project.newer_app_version'});
      check();
      console.log('project-query-ok', JSON.stringify(process.versions));
    } finally {
      await database.close();
    }
  `,
  );
  const executable = createRequire(import.meta.url)("electron") as string;
  const result = await promisify(execFile)(executable, [entry], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 30_000,
    windowsHide: true,
  });
  expect(result.stdout).toContain("project-query-ok");
});

describe("ProjectDatabase", () => {
  it("查询批次拒绝写 SQL，成功与失败都释放连接", async () => {
    const { database, lg_path } = await create_database_project("query");
    const before = fs.readFileSync(lg_path);
    await database.read_project_preview(lg_path);
    expect(fs.readFileSync(lg_path)).toEqual(before);
    expect(has_project_sidecar(lg_path)).toBe(false);
    let handle: Database | undefined;
    vi.spyOn(preview, "read_project_preview").mockImplementationOnce((db) => {
      handle = db;
      db.exec("DELETE FROM meta");
      throw new Error("write unexpectedly allowed");
    });
    await expect(database.read_project_preview(lg_path)).rejects.toMatchObject({
      cause: expect.objectContaining({ errcode: 8 }),
    });
    expect(handle?.isOpen).toBe(false);
    expect(fs.readFileSync(lg_path)).toEqual(before);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("高版本确认绑定重新读取的规范版本，等待期间保持单文件和原始事实", async () => {
    const { database, lg_path } = await create_database_project("newer");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_app_version", "02.001.0"),
    );
    {
      using db = new Database(lg_path);
      db.exec("ALTER TABLE assets DROP COLUMN sort_order");
    }
    const original = fs.readFileSync(lg_path);
    for (const confirmation of [undefined, true, "02.001.0", "2.0.0"]) {
      await expect(database.prepare(lg_path, confirmation)).rejects.toMatchObject({
        code: "project.newer_app_version",
        severity: "expected",
        public_details: { target_app_version: "2.1.0", current_app_version: "1.0.0" },
      });
      expect(fs.readFileSync(lg_path)).toEqual(original);
      expect(has_project_sidecar(lg_path)).toBe(false);
    }
    await database.prepare(lg_path, "2.1.0");
    expect(await read_meta(database, lg_path, "target_app_version", "")).toBe("02.001.0");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_app_version", "2.01.00"),
    );
    await database.prepare(lg_path, "2.1.0");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_app_version", "2.2.0"),
    );
    await expect(database.prepare(lg_path, "2.1.0")).rejects.toMatchObject({
      code: "project.newer_app_version",
      public_details: { target_app_version: "2.2.0" },
    });
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("无效版本字段允许准备并在事务中修正，缺失文件不会被查询创建", async () => {
    const { database, lg_path } = await create_database_project("invalid-version");
    {
      using db = new Database(lg_path);
      db.exec("UPDATE meta SET value = 'invalid-json' WHERE key = 'target_app_version'");
    }
    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "target_app_version", "")).toBe("1.0.0");
    const missing = project_path("missing.lg");
    await expect(database.prepare(missing)).rejects.toMatchObject({
      code: "project.not_found",
      public_details: { filename: "missing.lg" },
    });
    await expect(database.read_project_preview(missing)).rejects.toMatchObject({
      code: "project.not_found",
    });
    expect(fs.existsSync(missing)).toBe(false);
  });

  it.each(["sync", "async"] as const)("%s 作用域在操作完成后释放真实连接", async (mode) => {
    const { database, lg_path } = await create_database_project("scope-timing");
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const close = vi.spyOn(Database.prototype, "close");
    const read = (reader: ProjectDatabaseAccess) => {
      expect(reader.get_all_meta(lg_path).probe).toBe("scope-timing");
      expect(close).not.toHaveBeenCalled();
      return 42;
    };
    if (mode === "sync") expect(await database.read(lg_path, read)).toBe(42);
    else {
      const result = database.read(lg_path, async (reader) => {
        read(reader);
        entered.resolve();
        await finish.promise;
        return 42;
      });
      await entered.promise;
      expect(close).not.toHaveBeenCalled();
      finish.resolve();
      await expect(result).resolves.toBe(42);
    }
    expect(close).toHaveBeenCalledTimes(1);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("作用域保留主异常、关闭异常及已提交恢复信息", async () => {
    const { database, lg_path } = await create_database_project("scope-errors");
    const main = new Error("operation failed");
    const committed = new AppError("data.committed_sync_failed", {
      public_details: {
        committed: true,
        action: "reload_project",
        section_revisions: { items: 7 },
      },
    });
    for (const error of [main, committed, undefined])
      for (const close_fails of [false, true]) {
        const close = new Error("close failed");
        if (close_fails)
          vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
            throw close;
          });
        const operation = () => {
          if (error !== undefined) throw error;
          return 42;
        };
        let caught: unknown;
        try {
          const result = await database.read(lg_path, operation);
          expect(result).toBe(42);
        } catch (failure) {
          caught = failure;
        }
        if (error !== undefined && close_fails) {
          expect(caught).toHaveProperty("cause.errors", [
            error,
            expect.objectContaining({ cause: close }),
          ]);
          if (error === committed)
            expect(caught).toMatchObject({
              code: committed.code,
              public_details: committed.public_details,
            });
        } else if (error !== undefined) expect(caught).toBe(error);
        else if (close_fails) expect(caught).toHaveProperty("cause", close);
        else expect(caught).toBeUndefined();
        await database.close();
        vi.restoreAllMocks();
      }
  });

  it("新建拒绝已有目标并保留原有内容", async () => {
    const database = create_database();
    const target = project_path("existing.lg");
    fs.writeFileSync(target, "existing content");
    await expect((async () => await database.create_project(target))()).rejects.toThrow(
      expect.objectContaining({ code: "project.already_exists" }),
    );
    expect(fs.readFileSync(target, "utf8")).toBe("existing content");
  });

  it("WAL 初始化失败会关闭连接并删除本次创建的空文件", async () => {
    const database = create_database();
    const target = project_path("failed-wal.lg");
    const original = Database.prototype.exec;
    const failure = vi.spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      sql,
    ) {
      if (sql === "PRAGMA journal_mode=WAL")
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      return original.call(this, sql);
    });
    await expect((async () => await database.create_project(target))()).rejects.toThrow(
      expect.objectContaining({ code: "database.busy" }),
    );
    expect(fs.existsSync(target)).toBe(false);
    expect(has_project_sidecar(target)).toBe(false);
    failure.mockRestore();
    await database.create_project(target, (writer) => writer.set_meta(target, "probe", "retry"));
    expect(await read_meta(database, target, "probe", "")).toBe("retry");
  });

  it("提交后关闭失败保留工程并明确禁止重放写入", async () => {
    const database = create_database();
    const target = project_path("committed.lg");
    vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close failed");
    });
    await expect(
      (async () =>
        await database.create_project(target, (writer) =>
          writer.set_meta(target, "probe", "committed"),
        ))(),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "data.committed_sync_failed",
        public_details: { committed: true, action: "reload_project" },
      }),
    );
    expect(fs.existsSync(target)).toBe(true);
    await database.close();
    expect(await read_meta(database, target, "probe", "")).toBe("committed");
  });

  it("新建失败且清理失败时保留两个异常与残留文件", async () => {
    const native_fs = new NativeFs();
    const database = new ProjectDatabase("1.0.0", native_fs);
    cleanup_databases.push(database);
    const target = project_path("cleanup-failed.lg");
    vi.spyOn(native_fs, "unlink").mockImplementationOnce(() => {
      throw new Error("remove failed");
    });
    let failure: unknown;
    try {
      await database.create_project(target, () => {
        throw new Error("initialize failed");
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toHaveProperty("cause.errors", [
      expect.objectContaining({ cause: expect.objectContaining({ message: "initialize failed" }) }),
      expect.objectContaining({ cause: expect.objectContaining({ message: "remove failed" }) }),
    ]);
    expect(fs.existsSync(target)).toBe(true);
  });

  it.each([false, true])(
    "真实进程持锁：持续占用=%s",
    async (persistent) => {
      const target = project_path("locked.lg");
      // 子进程独立释放锁，父进程阻塞在 Database 时仍能观察真实 SQLite 等待行为。
      const child = spawn(
        process.execPath,
        [
          "--input-type=commonjs",
          "-e",
          `
      const { Database } = require('node:sqlite');
      const db = new Database(process.argv[1]);
      db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
      process.on('message', (delay) => {
        setTimeout(() => { db.exec('COMMIT'); db.close(); process.disconnect(); }, delay);
        process.send('armed');
      });
      process.send('locked');
    `,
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
          await expect((async () => await database.prepare(target))()).rejects.toThrow(
            expect.objectContaining({
              code: "database.busy",
              severity: "warning",
              diagnostic_context: expect.objectContaining({
                operation: "query",
                sqlite_code: 5,
              }),
            }),
          );
          child.send(0);
        } else {
          await database.prepare(target);
        }
        await exited;
        await database.prepare(target);
        await database.transaction(target, (writer) =>
          writer.set_meta(target, "probe", "available"),
        );
        expect(await read_meta(database, target, "probe", "")).toBe("available");
      } finally {
        if (child.exitCode === null) child.kill();
        await exited;
      }
    },
    15000,
  );

  it("新库直接使用 FULL 回收模式并登记当前版本与历史迁移", async () => {
    const database = create_database();
    const lg_path = project_path("auto-vacuum-full.lg");

    const sql = vi.spyOn(Database.prototype, "exec");
    await database.create_project(lg_path);

    expect(read_auto_vacuum_mode(lg_path)).toBe(1);
    expect(sql).not.toHaveBeenCalledWith("VACUUM");
    const key = PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY;
    using upgraded = new Database(":memory:");
    migrations.run_project_database_migrations(upgraded, "1.0.0");
    const expected = upgraded.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    expect(await read_meta(database, lg_path, key, null)).toEqual(
      JSON.parse(String(expected!.value)),
    );
    expect(await read_meta(database, lg_path, "target_app_version", null)).toBe("1.0.0");
  });

  it("首次打开历史工程时回收空闲页并保留项目事实", async () => {
    const lg_path = project_path("legacy-auto-vacuum.lg");
    create_legacy_project(lg_path, "legacy-auto-vacuum");
    {
      using db = new Database(lg_path);
      db.exec("CREATE TABLE retired_payload (data BLOB NOT NULL)");
      db.prepare("INSERT INTO retired_payload (data) VALUES (?)").run(
        Buffer.alloc(2 * 1024 * 1024, 0x41),
      );
      db.exec("DELETE FROM retired_payload");
    }
    const size_before_open = fs.statSync(lg_path).size;
    const database = create_database();

    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "probe", "")).toBe("legacy-auto-vacuum");

    expect(read_auto_vacuum_mode(lg_path)).toBe(1);
    expect(fs.statSync(lg_path).size).toBeLessThan(size_before_open);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("物理整理失败时仍可读取历史工程", async () => {
    const lg_path = project_path("deferred-auto-vacuum.lg");
    create_legacy_project(lg_path, "deferred-auto-vacuum");
    const database = create_database();
    const original_exec = Database.prototype.exec;
    let vacuum_failed = false;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql) {
      if (sql === "VACUUM") {
        vacuum_failed = true;
        throw new Error("vacuum unavailable");
      }
      return Reflect.apply(original_exec, this, [sql]) as void;
    });

    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "probe", "")).toBe("deferred-auto-vacuum");
    expect(vacuum_failed).toBe(true);
    expect(read_auto_vacuum_mode(lg_path)).toBe(0);
  });

  it("快照保留原工程字节与副文件，包含异常退出遗留 WAL 中的已提交数据", async () => {
    const { database, lg_path } = await create_database_project("snapshot-clean");
    const crashed_path = create_crashed_project(lg_path, "snapshot-crashed.lg");
    const crashed_bytes = read_project_data(crashed_path);
    const clean_bytes = read_project_data(lg_path);

    await database.export_snapshot(crashed_path, project_path("crashed-copy.lg"));
    await database.export_snapshot(lg_path, project_path("clean-copy.lg"));

    expect(read_project_data(crashed_path)).toEqual(crashed_bytes);
    expect(read_project_data(lg_path)).toEqual(clean_bytes);
    expect(has_project_sidecar(lg_path)).toBe(false); // 无 WAL 时不留下副文件。
    expect(await read_meta(database, project_path("crashed-copy.lg"), "wal_probe", null)).toBe(
      "wal",
    );

    const missing_output = project_path("missing-snapshot.lg");
    await expect(
      database.export_snapshot(project_path("missing.lg"), missing_output),
    ).rejects.toMatchObject({ code: "project.not_found" });
    expect(fs.existsSync(missing_output)).toBe(false);
  });

  it("重命名保留遗留 WAL 中已提交的数据", async () => {
    const { database, lg_path } = await create_database_project("rename-clean");
    const source_path = create_crashed_project(lg_path, "rename-crashed.lg");
    const target_path = project_path("renamed.lg");

    await database.move_project_file(source_path, target_path);

    expect(await read_meta(database, target_path, "wal_probe", null)).toBe("wal");
    expect(fs.existsSync(source_path)).toBe(false);
    expect(has_project_sidecar(source_path)).toBe(false);
  });

  it("跨文件系统移动在目标目录原子复制后删除源工程", async () => {
    const { lg_path: source_path } = await create_database_project("move-cross-volume");
    const target_path = project_path("moved-cross-volume.lg");
    const native = new NativeFs();
    const rename = native.rename.bind(native);
    vi.spyOn(native, "rename").mockImplementation((source, destination) => {
      if (source === source_path && destination === target_path) {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      }
      rename(source, destination);
    });
    const database = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(database);

    await database.move_project_file(source_path, target_path);

    expect(fs.existsSync(source_path)).toBe(false);
    expect(await read_meta(database, target_path, "probe", null)).toBe("move-cross-volume");
  });

  it("跨文件系统复制完成但源文件无法删除时移除目标副本", async () => {
    const { lg_path: source_path } = await create_database_project("move-source-locked");
    const target_path = project_path("move-source-locked-target.lg");
    const native = new NativeFs();
    const rename = native.rename.bind(native);
    const unlink = native.unlink.bind(native);
    vi.spyOn(native, "rename").mockImplementation((source, destination) => {
      if (source === source_path && destination === target_path)
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      rename(source, destination);
    });
    vi.spyOn(native, "unlink").mockImplementation((target, options) => {
      if (target === source_path) throw new Error("source locked");
      unlink(target, options);
    });
    const database = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(database);

    await expect(database.move_project_file(source_path, target_path)).rejects.toMatchObject({
      code: "file.io_failed",
    });

    expect(fs.existsSync(source_path)).toBe(true);
    expect(fs.existsSync(target_path)).toBe(false);
  });

  it("改名预检区分目标副文件与源工程自己的 WAL", async () => {
    const { database, lg_path } = await create_database_project("rename-source");
    for (const suffix of ["-wal", "-shm"]) {
      const target = project_path(`occupied${suffix}.lg`);
      fs.writeFileSync(target + suffix, "occupied");
      expect(() => database.check_rename_project_target(lg_path, target)).toThrow(
        expect.objectContaining({ code: "project.already_exists" }),
      );
    }
    if (process.platform === "win32") {
      const source = create_crashed_project(lg_path, "rename-wal.lg");
      const target = project_path("RENAME-WAL.lg");
      expect(fs.existsSync(source + "-wal")).toBe(true);
      expect(() => database.check_rename_project_target(source, target)).not.toThrow();
      await database.move_project_file(source, target);
      expect(await read_meta(database, target, "wal_probe", null)).toBe("wal");
    }
  });

  it("替换失败时被覆盖工程连同遗留 WAL 原样归位，成功后新工程不重放旧 WAL", async () => {
    const { lg_path } = await create_database_project("replace-old");
    const target_path = create_crashed_project(lg_path, "replace-target.lg");
    const target_bytes = read_project_data(target_path);
    const { database: next_database, lg_path: next_path } =
      await create_database_project("replace-next");
    await next_database.transaction(next_path, (writer) =>
      writer.set_meta(next_path, "replace_probe", "next"),
    );
    const native = new NativeFs();
    const rename = native.rename.bind(native);
    const rename_spy = vi.spyOn(native, "rename").mockImplementation((source, destination) => {
      if (source === next_path) throw new Error("target locked");
      rename(source, destination);
    });
    const database = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(database);

    await expect(database.replace_project_file(next_path, target_path)).rejects.toThrow();
    expect(read_project_data(target_path)).toEqual(target_bytes);
    expect(fs.readdirSync(temp_dir).sort()).toEqual([
      "replace-next.lg",
      "replace-old.lg",
      "replace-target.lg",
      "replace-target.lg-wal",
    ]);

    rename_spy.mockRestore();
    await database.replace_project_file(next_path, target_path);
    expect(await read_meta(database, target_path, "replace_probe", null)).toBe("next");
    expect(await read_meta(database, target_path, "wal_probe", null)).toBeNull();
    expect(fs.readdirSync(temp_dir).sort()).toEqual(["replace-old.lg", "replace-target.lg"]);
  });

  it("替换后的备份清理失败仍报告已提交，并保留新工程", async () => {
    const { lg_path: target_path } = await create_database_project("cleanup-old");
    const { lg_path: source_path } = await create_database_project("cleanup-new");
    const native = new NativeFs();
    const database = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(database);
    vi.spyOn(native, "unlink").mockImplementation(() => {
      throw new Error("backup locked");
    });

    await expect(database.replace_project_file(source_path, target_path)).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true },
    });
    expect(await read_meta(database, target_path, "probe", null)).toBe("cleanup-new");
  });

  it("普通 scoped 操作结束后不常驻 WAL 副文件", async () => {
    const database = create_database();
    const lg_path = project_path("scoped.lg");

    await database.create_project(lg_path);
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_language", "ZH"),
    );
    await read_meta(database, lg_path, "target_language", "");

    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("首次打开旧工程时写回质量规则身份并满足严格读取契约", async () => {
    const { database, lg_path } = await create_database_project("legacy-quality-rule-identity");
    await database.transaction(lg_path, (writer) =>
      writer.set_rules(lg_path, "glossary", [{ src: "缺失身份", dst: "译文" }]),
    );
    const applied_ids = (await read_meta(
      database,
      lg_path,
      PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
      [],
    )) as string[];
    await database.close_project(lg_path);
    // 新工程已登记全部迁移，移除目标 id 才能模拟历史工程首次打开。
    {
      using legacy_db = new Database(lg_path);
      legacy_db
        .prepare("UPDATE meta SET value = ? WHERE key = ?")
        .run(
          JsonTool.stringifyStrict(
            applied_ids.filter((id) => id !== "quality-rule-entry-identity"),
          ),
          PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
        );
    }

    await database.prepare(lg_path);
    const quality = await database.read(lg_path, (reader) => {
      const data_reader = new ProjectDataReader(reader);
      return data_reader.build_quality_block(lg_path, data_reader.get_all_meta(lg_path));
    });
    expect(quality.glossary.entries).toHaveLength(1);

    expect(await database.get_rules(lg_path, "glossary")).toEqual([
      { entry_id: expect.any(String), src: "缺失身份", dst: "译文" },
    ]);
    expect(
      await read_meta(
        database,
        lg_path,
        PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
        [],
      ),
    ).toContain("quality-rule-entry-identity");
  });

  it("作用域结束后旧访问对象失效，排队读取等待事务提交", async () => {
    const { database, lg_path } = await create_database_project("queued");
    const read_path =
      process.platform === "win32" ? path.join(path.dirname(lg_path), "QUEUED.lg") : lg_path;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let saved: ProjectDatabaseAccess | undefined;
    const transaction = database.transaction(lg_path, async (writer) => {
      saved = writer;
      writer.set_meta(read_path, "value", 42);
      entered.resolve();
      await finish.promise;
    });
    await entered.promise;
    let read_finished = false;
    const read = database.get_all_meta(read_path).then((meta) => {
      read_finished = true;
      return meta;
    });
    let preview_finished = false;
    const preview = database.read_project_preview(read_path).then((value) => {
      preview_finished = true;
      return value;
    });
    await Promise.resolve();
    expect(preview_finished).toBe(false);
    expect(read_finished).toBe(false);
    expect(has_project_sidecar(lg_path)).toBe(true);
    finish.resolve();
    await transaction;
    expect(await read).toHaveProperty("value", 42);
    expect((await preview).file_paths).toEqual([]);
    expect(() => saved!.get_all_meta(lg_path)).toThrow();
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("关闭失败保留连接，后续收尾可以重试", async () => {
    const { database, lg_path } = await create_database_project("close-retry");
    vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close failed");
    });
    await expect(database.get_all_meta(lg_path)).rejects.toThrow();
    await database.close();
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("项目数据库初始化失败时关闭连接并保留原始原因", async () => {
    const database = create_database();
    const lg_path = project_path("open-failed.lg");
    fs.writeFileSync(lg_path, "");
    const open_failure = new Error("migration failed");
    let connection_close: MockInstance | null = null;
    vi.spyOn(migrations, "run_project_database_migrations").mockImplementationOnce((db) => {
      connection_close = vi.spyOn(db, "close");
      throw open_failure;
    });

    await expect((async () => await database.prepare(lg_path))()).rejects.toThrow(
      expect.objectContaining({
        cause: open_failure,
        diagnostic_context: expect.objectContaining({ operation: "migration" }),
      }),
    );

    expect(connection_close).not.toBeNull();
    expect(connection_close).toHaveBeenCalledTimes(1);
  });

  it("事务失败时回滚已排队写入", async () => {
    const database = create_database();
    const lg_path = project_path("rollback.lg");
    await database.create_project(lg_path);

    await expect(
      database.transaction(lg_path, (database) => {
        database.set_meta(lg_path, "target_language", "ZH");
        throw new Error("rollback");
      }),
    ).rejects.toThrow(
      expect.objectContaining({ cause: expect.objectContaining({ message: "rollback" }) }),
    );

    expect(await read_meta(database, lg_path, "target_language", "missing")).toBe("missing");
  });

  it("创建工程事务失败时先结束 scoped 连接再删除新文件", async () => {
    const database = create_database();
    const lg_path = project_path("create-rollback.lg");

    await expect(
      (async () =>
        await database.create_project(lg_path, (database) => {
          database.set_meta(lg_path, "target_language", "ZH");
          throw new Error("rollback");
        }))(),
    ).rejects.toThrow(
      expect.objectContaining({ cause: expect.objectContaining({ message: "rollback" }) }),
    );

    expect(fs.existsSync(lg_path)).toBe(false);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("回滚失败时保留两个原因并关闭失效连接", async () => {
    const { database, lg_path } = await create_database_project("rollback-failed");
    const original = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql) {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
      return original.call(this, sql);
    });
    let failure: unknown;
    try {
      await database.transaction(lg_path, (database) => {
        database.set_meta(lg_path, "target_language", "ZH");
        throw new Error("write failed");
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toHaveProperty("cause.errors", [
      expect.objectContaining({ message: "write failed" }),
      expect.objectContaining({ message: "rollback failed" }),
    ]);
    expect(has_project_sidecar(lg_path)).toBe(false);
    expect(await read_meta(database, lg_path, "target_language", "missing")).toBe("missing");
  });
});
