import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve_app_locale } from "../../domain/app-language";
import type { MutableJsonRecord } from "../../domain/json";
import { format_i18n_message } from "../../shared/i18n";
import type { LogAppendPayload } from "../../shared/log";
import { evb_fixture } from "../../test/evb-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { wolf_archive_fixture } from "../../test/wolf-archive-fixture";
import { wolf_files } from "../../test/wolf-fixture";
import { read_zip_fixture, zip_text } from "../../test/zip-fixture";
import { AppPathService } from "../app/app-path-service";
import type { AppSettingService } from "../app/app-setting-service";
import { ProjectDatabase, ProjectDatabaseAccess } from "../database/database-operations";
import { FileFormatService } from "../file/file-format-service";
import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import { LogWriter } from "../log/log-manager";
import { ProjectLifecycleService } from "./project-lifecycle-service";

describe("ProjectLifecycleService", () => {
  const signal = new AbortController().signal;
  const cleanup_paths: string[] = [];
  const open_dbs: ProjectDatabase[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const db of open_dbs.splice(0)) await db.close();
    for (const p of cleanup_paths.splice(0)) fs.rmSync(p, { force: true, recursive: true });
  });

  function create_temp_dir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-lifecycle-"));
    cleanup_paths.push(dir);
    return dir;
  }

  function write_file(file_path: string, content = "demo"): string {
    fs.mkdirSync(path.dirname(file_path), { recursive: true });
    fs.writeFileSync(file_path, content, "utf-8");
    return file_path;
  }

  function create_db(): ProjectDatabase {
    const db = new ProjectDatabase("1.0.0");
    open_dbs.push(db);
    return db;
  }

  function create_log_manager() {
    const record = vi.fn<(payload: LogAppendPayload) => void>();
    return Object.assign(new LogWriter(record), { record });
  }

  function create_service(
    options: {
      app_root?: string;
      database?: ProjectDatabase;
      config?: MutableJsonRecord;
      log_manager?: ReturnType<typeof create_log_manager>;
    } = {},
  ) {
    const app_root = options.app_root ?? create_temp_dir();
    const database = options.database ?? create_db();
    const log_manager = options.log_manager ?? create_log_manager();
    const setting_service = {
      read_app_language: () => options.config?.["app_language"] ?? "ZH",
      read_setting: vi.fn(() => ({ app_language: "ZH", ...options.config })),
    } as unknown as AppSettingService;
    const service = new ProjectLifecycleService(
      new GameDirectoryOperations(),
      database,
      setting_service,
      new AppPathService({ appRoot: app_root, builtinRoot: path.join(app_root, "builtin") }),
      log_manager,
    );
    return { service, database, app_root, log_manager };
  }

  it("默认工程名按文件、目录与多路径规则推导", () => {
    const root = create_temp_dir();
    const folder = path.join(root, "Game.v1.2");
    fs.mkdirSync(folder);
    const file = write_file(path.join(folder, "novel.part.txt"), "原文");
    const second = write_file(path.join(folder, "second.custom"), "原文");
    const { service } = create_service();
    for (const [source_paths, expected] of [
      [[file], "novel.part"],
      [[folder], "Game.v1.2"],
      [[file, second], "Game.v1.2"],
      [[second, second], "second"],
      [
        [
          path.join(path.parse(root).root, "missing-a.txt"),
          path.join(path.parse(root).root, "missing-b.txt"),
        ],
        "missing-a",
      ],
      [[], ""],
    ] as const) {
      expect(service.get_default_project_name({ source_paths: [...source_paths] })).toEqual({
        project_name: expected,
      });
    }
  });

  it("创建写入源语言、界面语言知识入口、预过滤与预览，重名自动递增序号，连续重开保持各自项目语言", async () => {
    const root = create_temp_dir();
    const source = write_file(path.join(root, "source", "script.txt"), "こんにちは");
    const database = create_db();
    const { service } = create_service({
      app_root: root,
      database,
      config: { app_language: "EN" },
    });

    const project_a = path.join(root, "a.lg");
    await service.create_project_commit(
      {
        path: project_a,
        source_paths: [path.dirname(source)],
        languages: { source_language: "JA", target_language: "EN" },
      },
      signal,
    );
    const knowledge = await database.read_knowledge(project_a);
    expect(knowledge).toContain(
      `# ${format_i18n_message(resolve_app_locale("EN"), "project_knowledge.title")}`,
    );
    expect(knowledge).toContain(path.dirname(source));
    expect(await database.get_all_asset_records(project_a)).toEqual([
      { path: "source/script.txt", sort_order: 0, file_type: "TXT" },
    ]);
    expect(await database.get_all_meta(project_a)).toMatchObject({
      source_language: "JA",
      target_language: "EN",
      mtool_optimizer_enable: true,
    });
    expect(await service.get_project_preview({ path: project_a })).toMatchObject({
      preview: { file_paths: ["source/script.txt"], translation_stats: { total_items: 1 } },
    });

    // 目标重名递增至可用序号，不覆盖旧文件
    const dup = write_file(path.join(root, "dup.lg"), "old-1");
    write_file(path.join(root, "dup_2.lg"), "old-2");
    expect(service.resolve_create_project_path(dup)).toBe(path.join(root, "dup_3.lg"));
    const created_dup = await service.create_project_commit(
      {
        path: dup,
        source_paths: [source],
        languages: { source_language: "ALL", target_language: "KO" },
      },
      signal,
    );
    expect(created_dup.path).toBe(path.join(root, "dup_3.lg"));
    expect(fs.readFileSync(dup, "utf-8")).toBe("old-1");

    // 连续加载不同语言的工程保留各自配置
    await expect(service.load_project(project_a, undefined)).resolves.toMatchObject({
      settings: { source_language: "JA", target_language: "EN" },
    });
    await expect(service.load_project(created_dup.path, undefined)).resolves.toMatchObject({
      settings: { source_language: "ALL", target_language: "KO" },
    });
    await expect(service.load_project(project_a, undefined)).resolves.toMatchObject({
      settings: { source_language: "JA", target_language: "EN" },
    });
  });

  it("创建写入有效默认预设及修订，跳过缺失预设并记录告警", async () => {
    const app_root = create_temp_dir();
    const project_dir = fs.mkdtempSync(path.join(app_root, "projects-"));
    const alias = path.join(app_root, "projects-link");
    fs.symlinkSync(project_dir, alias, "junction");
    const project_path = path.join(alias, "nested", "presets.lg");
    write_file(
      path.join(app_root, "builtin", "glossary", "preset", "base.json"),
      '[{"src":"魔力","dst":"Mana"}]',
    );
    write_file(
      path.join(app_root, "builtin", "translation_prompt", "preset", "base.txt"),
      "翻译提示词",
    );
    const { service, database, log_manager } = create_service({
      app_root,
      config: {
        glossary_default_preset: "builtin:base.json",
        text_preserve_default_preset: "builtin:missing.json",
        translation_custom_prompt_default_preset: "builtin:base.txt",
      },
    });

    await service.create_project_commit({ source_paths: [], path: project_path }, signal);
    expect(await database.get_rules(project_path, "glossary")).toMatchObject([
      { src: "魔力", dst: "Mana" },
    ]);
    expect(await database.get_rule_text(project_path, "translation_prompt")).toBe("翻译提示词");
    expect(await database.get_all_meta(project_path)).toMatchObject({
      glossary_enable: true,
      text_preserve_mode: "smart",
      translation_prompt_enable: true,
      "quality_rule_revision.glossary": 1,
      "quality_prompt_revision.translation": 1,
    });
    expect(log_manager.record).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warning",
        source: "project-lifecycle",
        context: expect.objectContaining({ virtual_id: "builtin:missing.json" }),
      }),
    );
    expect(log_manager.record).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        source: "project-lifecycle",
        scope: { project_path: fs.realpathSync.native(project_path) },
      }),
    );
  });

  it("新建游戏只发现一次、准备前通知且遵守包顺序，直接包文件被忽略，创建与重开快照一致", async () => {
    const root = create_temp_dir();
    const game = path.join(root, "ordered");
    fs.mkdirSync(game);
    for (const [name, text] of [
      ["game.pck", "base"],
      ["patch2.pck", "two"],
      ["patch10.pck", "ten"],
    ] as const) {
      fs.writeFileSync(
        path.join(game, name),
        godot_pack_fixture(new Map([...create_godot_fixture(), ["main.gd", Buffer.from(text)]])),
      );
    }
    const { service, database } = create_service();

    // 直接传入 .pck 载体不改动原件
    const empty = path.join(root, "empty.lg");
    const carrier = path.join(game, "game.pck");
    await service.create_project_commit({ path: empty, source_paths: [carrier] }, signal);
    expect(await database.get_all_asset_records(empty)).toEqual([]);

    // 残缺包顺序在准备前拒绝
    const project = path.join(root, "ordered.lg");
    await expect(
      service.create_project_commit(
        {
          path: project,
          source_paths: [game],
          godot_pack_orders: [{ game_root: game, ordered_pcks: ["game.pck"] }],
        },
        signal,
      ),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(fs.existsSync(project)).toBe(false);

    // 正确顺序：只发现一次，notify 先于解包准备
    const discover = vi.spyOn(FileFormatService.prototype, "collect_source_file_entries");
    const notify = vi.fn(() => {
      expect(fs.existsSync(carrier)).toBe(true);
    });
    await service.create_project_commit(
      {
        path: project,
        source_paths: [game],
        godot_pack_orders: [
          { game_root: game, ordered_pcks: ["game.pck", "patch10.pck", "patch2.pck"] },
        ],
      },
      signal,
      notify,
    );
    expect(discover).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(game, "main.gd"), "utf8")).toBe("two");
    expect(fs.existsSync(carrier)).toBe(false);

    // 创建复用预过滤快照不回读 items，重开快照一致
    const wolf_dir = path.join(root, "wolf");
    const exe = write_file(path.join(wolf_dir, "GamePro.exe"));
    fs.writeFileSync(
      path.join(wolf_dir, "Data.wolf"),
      await wolf_archive_fixture(new Map([...wolf_files()].map(([n, b]) => [n.slice(5), b])), 0),
    );
    const wolf_lg = path.join(root, "wolf.lg");
    const reads = vi.spyOn(ProjectDatabaseAccess.prototype, "get_all_items");
    const { snapshot: created_snapshot } = await service.create_project_commit(
      { path: wolf_lg, source_paths: [exe] },
      signal,
    );
    expect(reads).not.toHaveBeenCalled();
    expect(created_snapshot.files["wolf.wolfrpg"]).toMatchObject({ file_type: "WOLFRPG" });
    const { meta: _cm, ...created } = created_snapshot;
    const { meta: _lm, ...loaded } = await service.load_project(wolf_lg, undefined);
    expect(loaded).toEqual(created);
  });

  it("拒绝非法初始语言、旧前端 draft 载荷与来源路径冲突且不创建工程", async () => {
    const root = create_temp_dir();
    const { service } = create_service();
    const target = path.join(root, "bad.lg");

    await expect(
      service.create_project_commit(
        {
          source_paths: [],
          path: target,
          languages: { source_language: "JA", target_language: "ALL" },
        },
        signal,
      ),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    await expect(
      service.create_project_commit(
        { source_paths: [], path: target, draft: { files: [], items: [] } },
        signal,
      ),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    const game = path.join(root, "game");
    write_file(path.join(game, "data/System.json"), "{}");
    write_file(path.join(game, "js/rmmz_core.js"), "");
    const readme = write_file(path.join(root, "other", "game", "readme.txt"), "说明");
    const notify = vi.fn();
    await expect(
      service.create_project_commit(
        { path: target, source_paths: [game, path.dirname(readme)] },
        signal,
        notify,
      ),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { conflicts: [{ conflict: "game", files: [game, readme] }] },
    });
    expect(notify).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(false);
  });

  it("来源解析失败按原稿可靠性处理：可靠原稿与零条目脚本仍保存并记告警，无资产保存时失败", async () => {
    const root = create_temp_dir();
    const { service, database, log_manager } = create_service({ app_root: root });

    // 部分失败：损坏 json 保留底稿、损坏 evb 跳过、正常 txt 入库
    const mixed = path.join(root, "mixed");
    write_file(path.join(mixed, "script.txt"), "こんにちは");
    const broken_json = write_file(path.join(mixed, "broken.json"), "{");
    const broken_evb = path.join(mixed, "broken.exe");
    fs.writeFileSync(broken_evb, evb_fixture(new Map()).subarray(0, -1));
    const partial_lg = path.join(root, "partial.lg");
    await expect(
      service.create_project_commit({ source_paths: [mixed], path: partial_lg }, signal),
    ).resolves.toMatchObject({ source_operation: { saved_assets: 2, directory_changes: [] } });
    expect(
      (await database.get_all_asset_records(partial_lg)).map((a) => [a.path, a.file_type]),
    ).toEqual([
      ["mixed/broken.json", "NONE"],
      ["mixed/script.txt", "TXT"],
    ]);
    expect(log_manager.record).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warning",
        context: expect.objectContaining({ source_path: broken_json }),
      }),
    );

    // 零条目语法错误脚本仍保存容器并记告警
    const game = path.join(root, "rm");
    write_file(path.join(game, "data/System.json"), "{}");
    write_file(path.join(game, "js/rmmz_core.js"), "");
    write_file(path.join(game, "js/plugins/bad.js"), "<test>");
    const rm_lg = path.join(root, "rm.lg");
    await service.create_project_commit({ source_paths: [game], path: rm_lg }, signal);
    const archive = read_zip_fixture((await database.read_asset_content(rm_lg, "rm.rpgmaker"))!);
    expect(zip_text(archive, "js/plugins/bad.js")).toBe("<test>");
    expect(await database.get_all_items(rm_lg)).toEqual([]);

    // 无任何来源保存时拒绝创建
    const only_bad = path.join(root, "only-bad");
    fs.mkdirSync(only_bad);
    fs.writeFileSync(path.join(only_bad, "bad.exe"), evb_fixture(new Map()).subarray(0, -1));
    await expect(
      service.create_project_commit(
        { source_paths: [only_bad], path: path.join(root, "none.lg") },
        signal,
      ),
    ).rejects.toMatchObject({
      code: "file.parse_failed",
      public_details: { source_operation: { saved_assets: 0, directory_changes: [] } },
    });
  });

  it("打开工程以 meta 与旧 prefilter_config 为准不改写，高版本工程确认前不写入", async () => {
    const root = create_temp_dir();
    const { service, database } = create_service({ config: { mtool_optimizer_enable: true } });

    const legacy = path.join(root, "legacy.lg");
    await database.create_project(legacy, (w) => {
      w.upsert_meta_entries(legacy, {
        target_language: "DE",
        mtool_optimizer_enable: false,
        prefilter_config: { source_language: "EN", mtool_optimizer_enable: true },
      });
      w.add_asset(legacy, "script.txt", Buffer.from("こんにちは"), "TXT");
    });
    const patch_spy = vi.spyOn(ProjectDatabaseAccess.prototype, "patch_item_translation_fields");
    await expect(service.load_project(legacy, undefined)).resolves.toMatchObject({
      settings: { source_language: "EN", target_language: "DE", mtool_optimizer_enable: false },
    });
    expect(patch_spy).not.toHaveBeenCalled();

    const newer = path.join(root, "newer.lg");
    await database.create_project(newer, (w) => w.set_meta(newer, "target_app_version", "2.0.0"));
    const before = fs.readFileSync(newer);
    await expect(service.load_project(newer, undefined)).rejects.toMatchObject({
      code: "project.newer_app_version",
      public_details: { target_app_version: "2.0.0", current_app_version: "1.0.0" },
    });
    expect(fs.readFileSync(newer)).toEqual(before);
    await service.load_project(newer, "2.0.0");
    expect((await database.get_all_meta(newer)).target_app_version).toBe("2.0.0");
  });

  it("create/load 快照准备失败回滚磁盘改动，提交后关闭失败返回 committed_sync_failed", async () => {
    const root = create_temp_dir();
    const { service, database } = create_service();

    for (const op of ["create", "load"] as const) {
      const p = path.join(root, `rollback-${op}.lg`);
      if (op === "load")
        await database.create_project(p, (w) => w.set_meta(p, "updated_at", "before"));
      vi.spyOn(ProjectDatabaseAccess.prototype, "get_rules").mockImplementationOnce(() => {
        throw new Error("snapshot failed");
      });
      await expect(
        op === "create"
          ? service.create_project_commit({ path: p, source_paths: [] }, signal)
          : service.load_project(p, undefined),
      ).rejects.toThrow("snapshot failed");
      if (op === "create") expect(fs.existsSync(p)).toBe(false);
      else expect(await database.get_all_meta(p)).toMatchObject({ updated_at: "before" });
    }

    const close_err_path = path.join(root, "close-fail.lg");
    await database.create_project(close_err_path, (w) =>
      w.set_meta(close_err_path, "updated_at", "before"),
    );
    const tx = database.transaction.bind(database);
    vi.spyOn(database, "transaction").mockImplementationOnce((proj, cb) =>
      tx(proj, (w) => {
        const res = cb(w);
        vi.spyOn(Database.prototype, "close").mockImplementationOnce(() => {
          throw new Error("close failed");
        });
        return res;
      }),
    );
    await expect(service.load_project(close_err_path, undefined)).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true, action: "reload_project" },
    });
    await database.close_project(close_err_path);
    expect((await database.get_all_meta(close_err_path)).updated_at).not.toBe("before");
  });
});
