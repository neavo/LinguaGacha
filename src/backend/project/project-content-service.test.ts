import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonRecord, JsonValue } from "../../domain/json";
import {
  create_workbench_delete_files_plan,
  create_workbench_import_files_plan,
  create_workbench_rename_file_plan,
  create_workbench_reorder_plan,
  create_workbench_reset_file_plan,
  type WorkbenchImportFileCandidate,
} from "../../shared/workbench/workbench-command-planner";
import { evb_fixture } from "../../test/evb-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { image_fixture } from "../../test/image-fixture";
import { read_zip_fixture, write_zip } from "../../test/zip-fixture";
import { ProjectCache } from "../cache/project-cache";
import { ProjectDatabase, ProjectDatabaseAccess } from "../database/database-operations";
import { FileFormatService } from "../file/file-format-service";
import { ImageFormat } from "../file/image/image-format";
import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import type { LogManager } from "../log/log-manager";
import { ProjectOperationGate } from "../runtime-operation-gate";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import { ProjectContentService } from "./project-content-service";
import { get_section_revision } from "./project-data-reader";
import { ProjectSummaryService } from "./project-summary-service";
import { adapt_project_change, type ProjectChangePublisher } from "./project-write-event-adapter";
import { ProjectWriteStore } from "./project-write-store";

let temp_dir = "";
let db_seq = 0;
const open_dbs: ProjectDatabase[] = [];

const project_path = (name: string) => path.join(temp_dir, name);

async function read_meta(
  database: ProjectDatabase,
  lg_path: string,
  key: string,
  fallback: JsonValue = null,
) {
  return ((await database.get_all_meta(lg_path)) as JsonRecord)[key] ?? fallback;
}

function create_persistent_item(overrides: JsonRecord = {}): JsonRecord {
  const { item_id = 1, row_number = 1, ...rest } = overrides;
  return {
    id: item_id,
    src: "原文",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row: row_number,
    file_type: "TXT",
    file_path: "a.txt",
    status: "NONE",
    ...rest,
  };
}

async function create_service(
  publisher?: ProjectChangePublisher | null,
  log_manager: Pick<LogManager, "warning"> | null = { warning: vi.fn() },
) {
  const database = new ProjectDatabase("1.0.0");
  open_dbs.push(database);
  const lg_path = project_path(`demo-${++db_seq}.lg`);
  await database.create_project(lg_path);
  const publish =
    publisher === undefined
      ? vi.fn((payload: Parameters<typeof adapt_project_change>[1]) =>
          adapt_project_change(lg_path, payload),
        )
      : publisher;
  const runtime_gate = new ProjectOperationGate();
  const write_store = new ProjectWriteStore(database, vi.fn(), publish);
  const service = new ProjectContentService(
    new GameDirectoryOperations(),
    database,
    runtime_gate,
    lg_path,
    write_store,
    { read_app_language: () => "ZH" },
    undefined,
    log_manager,
  );
  return { database, service, runtime_gate, lg_path, publish, log_manager };
}

function pause_next_parse_asset() {
  const orig = FileFormatService.prototype.parse_asset;
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  vi.spyOn(FileFormatService.prototype, "parse_asset").mockImplementationOnce(async function (
    this: FileFormatService,
    ...args
  ) {
    started.resolve();
    await released.promise;
    return orig.apply(this, args);
  });
  return { parse_started: started.promise, release_parse: released.resolve };
}

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-content-service-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of open_dbs.splice(0)) await db.close();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

describe("ProjectContentService", () => {
  it("工作台全链路：预览、导入、缓存查询、重置、重排、改名与删除保持空格路径与空资产语义", async () => {
    const { database, service, lg_path, publish } = await create_service();
    await database.transaction(lg_path, (w) =>
      w.upsert_meta_entries(lg_path, { source_language: "ALL", mtool_optimizer_enable: true }),
    );
    const cache = new ProjectCache({
      projectPath: lg_path,
      database,
      logManager: null,
      workerClient: { run: vi.fn(), dispose: vi.fn() } as unknown as ComputeWorkerClient,
    });
    const summary = new ProjectSummaryService(lg_path, cache);
    const sources = [" a.json", "a.json", " blank.txt"].map(project_path);
    fs.writeFileSync(sources[0]!, JSON.stringify({ "line\nother": "", line: "" }));
    fs.writeFileSync(sources[1]!, JSON.stringify({ plain: "" }));
    fs.writeFileSync(sources[2]!, "");

    const preview = await service.preview_import_files({ source_paths: sources });
    const candidates = preview.files as unknown as WorkbenchImportFileCandidate[];
    expect(candidates.map((f) => f.file_path)).toEqual([" a.json", "a.json", " blank.txt"]);

    const import_plan = create_workbench_import_files_plan({
      state: { files: [], section_revisions: { files: 0, items: 0 } },
      preview,
      conflict_action: "skip",
    });
    await service.import_files(import_plan.requestBody as JsonRecord);
    const imported = await database.get_all_items(lg_path);
    expect(imported.filter((i) => i.file_path === " a.json").map((i) => i.status)).toEqual([
      "NONE",
      "RULE_SKIPPED",
    ]);

    await database.transaction(lg_path, (w) =>
      w.set_items(
        lg_path,
        imported.map((i) => ({ ...i, dst: "keep", status: "PROCESSED" })),
      ),
    );
    const read_state = async () => {
      await cache.refresh();
      const res = summary.read();
      return { files: res.snapshot.entries, section_revisions: res.sectionRevisions };
    };

    let state = await read_state();
    expect(state.files.find((f) => f.file_path === " blank.txt")).toMatchObject({
      file_type: "TXT",
      progress: { total_items: 0 },
    });

    await service.reset_files(
      create_workbench_reset_file_plan({ state, file_path: " a.json" }).requestBody as JsonRecord,
    );
    expect((await database.get_all_items(lg_path)).find((i) => i.file_path === "a.json")?.dst).toBe(
      "keep",
    );
    expect((publish as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      source: "project_reset_files",
      updatedSections: ["items"],
    });

    state = await read_state();
    const order = [" blank.txt", "a.json", " a.json"];
    await service.reorder_files(
      create_workbench_reorder_plan({ state, ordered_file_paths: order }).requestBody as JsonRecord,
    );
    expect((publish as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      source: "project_reorder_files",
      updatedSections: ["files"],
    });

    state = await read_state();
    expect(state.files.map((f) => f.file_path)).toEqual(order);
    await service.rename_file(
      create_workbench_rename_file_plan({
        state,
        file_path: " blank.txt",
        new_file_path: " moved.txt",
      }).requestBody as JsonRecord,
    );
    expect(await database.read_asset_content(lg_path, " moved.txt")).not.toBeNull();

    state = await read_state();
    await service.delete_files(
      create_workbench_delete_files_plan({ state, file_paths: [" a.json"] })
        .requestBody as JsonRecord,
    );
    expect((publish as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      source: "project_delete_files",
      updatedSections: ["files", "items"],
    });
    expect((await database.get_all_asset_records(lg_path)).map((f) => f.path)).toEqual([
      " moved.txt",
      "a.json",
    ]);
    expect((await database.get_all_items(lg_path)).map((i) => i.file_path)).toEqual(["a.json"]);
  });

  it("导入冲突策略：skip 保留旧资产、replace 保留排序并支持上下文继承（含 RULE_SKIPPED）", async () => {
    const { database, service, lg_path } = await create_service();
    const a_new = project_path("a-new.txt");
    const b_new = project_path("b.txt");
    fs.writeFileSync(a_new, "前文\nEV1\n后文", "utf-8");
    fs.writeFileSync(b_new, "新文件", "utf-8");
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, "a.txt", Buffer.from("旧"), "TXT", 3);
      w.set_items(
        lg_path,
        ["前文", "EV1", "后文"].map((src, i) =>
          create_persistent_item({
            item_id: i + 1,
            src,
            row_number: i,
            ...(src === "EV1" ? { dst: "事件一", status: "PROCESSED" } : {}),
          }),
        ),
      );
    });

    // skip 只新增非同名文件
    await service.import_files({
      files: [
        { source_path: a_new, file_path: "a.txt" },
        { source_path: b_new, file_path: "b.txt" },
      ],
      conflict_action: "skip",
      expected_section_revisions: { files: 0, items: 0 },
    });
    expect((await database.read_asset_content(lg_path, "a.txt"))?.toString()).toBe("旧");
    expect(
      (await database.get_all_asset_records(lg_path)).map((a) => [a.path, a.sort_order]),
    ).toEqual([
      ["a.txt", 0],
      ["b.txt", 1],
    ]);

    // replace + inherit 保留原有位置顺序并继承 RULE_SKIPPED 上下文译文
    await service.import_files({
      files: [{ source_path: a_new, file_path: "a.txt" }],
      conflict_action: "replace",
      inheritance_mode: "inherit",
      expected_section_revisions: { files: 1, items: 1 },
    });
    expect((await database.get_all_asset_records(lg_path))[0]).toEqual({
      path: "a.txt",
      sort_order: 0,
      file_type: "TXT",
    });
    expect(
      (await database.get_all_items(lg_path))
        .filter((i) => i.file_path === "a.txt")
        .map((i) => [i.src, i.dst, i.status]),
    ).toEqual([
      ["前文", "", "NONE"],
      ["EV1", "事件一", "PROCESSED"],
      ["后文", "", "NONE"],
    ]);

    // replace 不继承则清空译文
    await service.import_files({
      files: [{ source_path: a_new, file_path: "a.txt" }],
      conflict_action: "replace",
      expected_section_revisions: { files: 2, items: 2 },
    });
    expect(
      (await database.get_all_items(lg_path))
        .filter((i) => i.file_path === "a.txt")
        .every((i) => i.dst === ""),
    ).toBe(true);
  });

  it("导入预览固定修订与已有拼写，拒绝同批同名、同批同名游戏与绕过预览的祖先冲突", async () => {
    const { database, service, lg_path } = await create_service();
    const sources = ["left/ A.json", "right/A.json", "other/A.json"].map(project_path);
    for (const s of sources) {
      fs.mkdirSync(path.dirname(s), { recursive: true });
      fs.writeFileSync(s, "{}");
    }
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, " a.json", Buffer.from("{}"), "KVJSON");
      w.add_asset(lg_path, "a.json", Buffer.from("{}"), "KVJSON");
      w.add_asset(lg_path, "game", Buffer.from("原稿"), "TXT");
      w.set_meta(lg_path, "project_runtime_revision.files", 7);
    });

    const preview = await service.preview_import_files({ source_paths: sources.slice(0, 2) });
    expect(preview).toMatchObject({
      files_revision: 7,
      files: [
        { source_path: sources[0], file_path: " a.json", conflict: true },
        { source_path: sources[1], file_path: "a.json", conflict: true },
      ],
    });
    await expect(service.preview_import_files({ source_paths: sources })).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { conflicts: [{ conflict: "a.json", files: sources.slice(1) }] },
    });

    // 祖先冲突在预览和正式导入均拒绝且不改动原资产
    const dir = project_path("game");
    fs.mkdirSync(dir);
    const child = path.join(dir, "readme.txt");
    fs.writeFileSync(child, "新文");
    await expect(service.preview_import_files({ source_paths: [dir] })).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    await expect(
      service.import_files({
        files: [{ source_path: child, file_path: "game/readme.txt" }],
        conflict_action: "replace",
        expected_section_revisions: { files: 7, items: 0 },
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    // 同批同名游戏在准备前拒绝
    const prepare = vi.spyOn(FileFormatService.prototype, "prepare_source");
    const roots = [project_path("g1/sub"), project_path("g2/sub")];
    for (const r of roots) {
      fs.mkdirSync(path.join(r, "data"), { recursive: true });
      fs.mkdirSync(path.join(r, "js"), { recursive: true });
      fs.writeFileSync(path.join(r, "data/System.json"), "{}");
      fs.writeFileSync(path.join(r, "js/rmmz_core.js"), "");
    }
    await expect(service.preview_import_files({ source_paths: roots })).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("正式提交重新读取目标资产类型，排除不支持后缀，并按原稿可靠性处理损坏 JSON/EVB", async () => {
    const log_manager = { warning: vi.fn() };
    const { database, service, lg_path } = await create_service(undefined, log_manager);

    // 提交时以数据库最新 file_type 为准
    const actors = project_path("Actors.json");
    fs.writeFileSync(actors, '{"key":"追加"}');
    await database.transaction(lg_path, (w) =>
      w.add_asset(lg_path, "Actors.json", Buffer.from("{}"), "KVJSON"),
    );
    await service.import_files({
      files: [{ source_path: actors, file_path: "Actors.json", file_type: "MESSAGEJSON" }],
      conflict_action: "replace",
      expected_section_revisions: { files: 0, items: 0 },
    });
    expect(await database.get_all_items(lg_path)).toMatchObject([
      { src: "key", dst: "追加", file_type: "KVJSON" },
    ]);

    // 不支持扩展名排除，损坏 JSON 保留原稿（NONE），损坏 EVB 跳过并记告警
    const good = project_path("valid.txt");
    const broken_json = project_path("broken.json");
    const broken_evb = project_path("broken.exe");
    const ignored = project_path("ignored.xlsx");
    fs.writeFileSync(good, "新");
    fs.writeFileSync(broken_json, "{");
    fs.writeFileSync(broken_evb, evb_fixture(new Map()).subarray(0, -1));
    fs.writeFileSync(ignored, "x");
    const preview = await service.preview_import_files({
      source_paths: [good, broken_json, ignored],
    });
    expect(preview.files?.map((f) => f.file_path)).toEqual(["valid.txt", "broken.json"]);

    const ack = await service.import_files({
      files: [
        { source_path: good, file_path: "valid.txt" },
        { source_path: broken_json, file_path: "broken.json" },
        { source_path: broken_evb, file_path: "broken.exe" },
        { source_path: ignored, file_path: "ignored.xlsx" },
      ],
      conflict_action: "replace",
      expected_section_revisions: { files: 1, items: 1 },
    });
    expect(ack).toMatchObject({ accepted: true, source_operation: { saved_assets: 2 } });
    expect(
      (await database.get_all_asset_records(lg_path)).map((a) => [a.path, a.file_type]),
    ).toEqual([
      ["Actors.json", "KVJSON"],
      ["valid.txt", "TXT"],
      ["broken.json", "NONE"],
    ]);
    expect(log_manager.warning).toHaveBeenCalled();
  });

  it("apply_file_changes 支持按记录继承、争议 ID 回执、定向新增不触动旧条目与来源失败整批不提交", async () => {
    const { database, service, lg_path } = await create_service();
    const generic = project_path("rep.generic");
    const extra = project_path("extra.txt");
    const broken = project_path("broken.json");
    fs.writeFileSync(
      generic,
      write_zip(
        new Map([
          [
            "items.json",
            JSON.stringify([
              { message: "導入" },
              { message: "こんにちは" },
              { message: "こんにちは" },
              { message: "さようなら" },
              { message: "末尾" },
            ]),
          ],
        ]),
      ),
    );
    fs.writeFileSync(extra, "こんにちは");
    fs.writeFileSync(broken, "{broken");

    await database.transaction(lg_path, (w) => {
      w.set_meta(lg_path, "source_language", "JA");
      w.add_asset(lg_path, "old.txt", Buffer.from("old"), "TXT");
      w.set_items(lg_path, [
        ...["少数", "多数", "多数"].map((dst, i) =>
          create_persistent_item({
            item_id: 101 + i,
            file_path: "old.txt",
            row_number: i,
            src: "こんにちは",
            dst,
            status: "PROCESSED",
          }),
        ),
        create_persistent_item({
          item_id: 104,
          file_path: "old.txt",
          row_number: 3,
          src: "旧邻居",
        }),
        create_persistent_item({
          item_id: 105,
          file_path: "old.txt",
          row_number: 4,
          src: "さようなら",
          dst: "再见",
          status: "PROCESSED",
        }),
      ]);
    });
    const base_req = {
      projectPath: lg_path,
      source: "agent_workspace_apply",
      expectedSectionRevisions: { files: 0 },
      revisionSections: ["files" as const],
      updates: [],
      deletes: [],
      signal: new AbortController().signal,
    };

    // 来源缺失整批不提交
    expect(
      await service.apply_file_changes({
        ...base_req,
        creates: [{ source_path: extra }, { source_path: project_path("missing.txt") }],
      }),
    ).toMatchObject({ kind: "source_failed", failures: [{ op: "create", record: 1 }] });
    expect(await database.get_asset_count(lg_path)).toBe(1);

    // 重名冲突拒绝
    await expect(
      service.apply_file_changes({
        ...base_req,
        creates: [{ source_path: extra, file_path: "old.txt" }],
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    // 新增：按记录继承返回真实争议 ID，缺省不继承，损坏 JSON 仍保存原稿
    const res = await service.apply_file_changes({
      ...base_req,
      creates: [
        { source_path: generic, inheritance_mode: "inherit" },
        { source_path: extra, file_path: "chapter\\extra.txt" },
        { source_path: broken, original_source_path: "work/broken.json" },
      ],
    });
    if (res.kind !== "applied") throw new Error("expected applied");
    const saved = await database.get_all_items(lg_path);
    const disputed = saved.filter((i) => i.file_path === "rep.generic" && i.src === "こんにちは");
    expect(res.files.created[0]).toMatchObject({
      items: 5,
      inherited: 3,
      contested: [disputed.map((i) => i.id)],
    });
    expect(res.files.created[2]).toMatchObject({
      source_path: "work/broken.json",
      items: 0,
      parse_failed: ["broken.json"],
    });
    expect(saved.find((i) => i.file_path === "chapter/extra.txt")).toMatchObject({
      dst: "",
      status: "NONE",
    });
    expect(saved.filter((i) => i.file_path === "old.txt")).toHaveLength(5);
  });

  it("通用包支持离线重置、同批新增继承+删旧改名迁移，并完整保留二进制载荷", async () => {
    const { database, service, lg_path } = await create_service();
    const source = project_path("data.generic");
    const binary = new Uint8Array([0, 255, 128, 0]);
    const pack = (messages: string[]) =>
      write_zip(
        new Map<string, string | Uint8Array>([
          [
            "items.json",
            JSON.stringify(messages.map((message, record) => ({ message, locator: { record } }))),
          ],
          ["originals/data.bin", binary],
        ]),
      );
    const original = pack(["こんにちは", "さようなら"]);
    fs.writeFileSync(source, original);
    await service.import_files({
      files: [{ source_path: source, file_path: "data.generic" }],
      conflict_action: "skip",
      expected_section_revisions: { files: 0, items: 0 },
    });

    // 离线删除源文件仍可 reset_files
    fs.unlinkSync(source);
    await database.close_project(lg_path);
    await service.reset_files({
      file_paths: ["data.generic"],
      expected_section_revisions: { files: 1, items: 1 },
    });
    const items = await database.get_all_items(lg_path);
    await database.transaction(lg_path, (w) =>
      w.set_items(
        lg_path,
        items.map((i) => ({ ...i, status: "PROCESSED", dst: i.row === 0 ? "你好" : "再见" })),
      ),
    );

    // 新版继承 + 删除旧版并改名回原名
    fs.writeFileSync(source, pack(["さようなら", "こんにちは", "新しい"]));
    const rev = async () => ({
      files: get_section_revision(await database.get_all_meta(lg_path), "files"),
    });
    const req = {
      projectPath: lg_path,
      source: "agent_workspace_apply",
      revisionSections: ["files" as const],
      creates: [],
      updates: [],
      deletes: [],
      signal: new AbortController().signal,
    };
    await service.apply_file_changes({
      ...req,
      creates: [{ source_path: source, file_path: "v2/data.generic", inheritance_mode: "inherit" }],
      expectedSectionRevisions: await rev(),
    });
    await service.apply_file_changes({
      ...req,
      updates: [{ file_path: "v2/data.generic", new_file_path: "data.generic", line: 1 }],
      deletes: ["data.generic"],
      expectedSectionRevisions: await rev(),
    });
    expect((await database.get_all_items(lg_path)).map((i) => [i.file_path, i.src, i.dst])).toEqual(
      [
        ["data.generic", "さようなら", "再见"],
        ["data.generic", "こんにちは", "你好"],
        ["data.generic", "新しい", ""],
      ],
    );
    expect(
      read_zip_fixture((await database.read_asset_content(lg_path, "data.generic"))!).get(
        "originals/data.bin",
      ),
    ).toEqual(Buffer.from(binary));
  });

  it("图片原位替换保留同文不同译法、空译文及排除状态，坏包不覆盖旧资产，mode=none 清空译文", async () => {
    const { database, service, lg_path } = await create_service();
    const f = image_fixture(["first", "second", "empty", "excluded"]);
    const source = project_path("book.image");
    fs.writeFileSync(source, f.pack());
    const req = {
      projectPath: lg_path,
      source: "test",
      revisionSections: ["files" as const],
      creates: [],
      updates: [],
      deletes: [],
      signal: new AbortController().signal,
    };
    const rev = async () => ({
      files: get_section_revision(await database.get_all_meta(lg_path), "files"),
    });

    await service.apply_file_changes({
      ...req,
      creates: [{ source_path: source }],
      expectedSectionRevisions: await rev(),
    });
    const items = await database.get_all_items(lg_path);
    await database.transaction(lg_path, (w) =>
      w.set_items(
        lg_path,
        items.map((item, i) => ({
          ...item,
          status: i === 3 ? "EXCLUDED" : "PROCESSED",
          dst: ["是的", "嗯", "", "保留旧译文"][i]!,
        })),
      ),
    );

    f.book.pages.reverse();
    f.records.reverse();
    f.book.pages[2]!.regions[0]!.fontSize = 19;
    fs.writeFileSync(source, f.pack());
    const replaced = await service.apply_file_changes({
      ...req,
      replaces: [{ file_path: "book.image", source_path: source, inheritance_mode: "inherit" }],
      expectedSectionRevisions: await rev(),
    });
    expect(replaced).toMatchObject({
      kind: "applied",
      files: { replaced: [{ preserved: 3, inherited: 0, contested: [] }] },
    });
    expect((await database.get_all_items(lg_path)).map((i) => [i.status, i.dst])).toEqual([
      ["EXCLUDED", "保留旧译文"],
      ["PROCESSED", ""],
      ["PROCESSED", "嗯"],
      ["PROCESSED", "是的"],
    ]);
    const asset = (await database.read_asset_content(lg_path, "book.image"))!;
    expect(
      (await new ImageFormat().read(asset, "book.image")).image.book.pages[2]!.regions[0]!.fontSize,
    ).toBe(19);

    fs.writeFileSync(source, "broken");
    expect(
      await service.apply_file_changes({
        ...req,
        replaces: [{ file_path: "book.image", source_path: source, inheritance_mode: "inherit" }],
        expectedSectionRevisions: await rev(),
      }),
    ).toMatchObject({ kind: "source_failed", failures: [{ op: "replace", record: 0 }] });
    expect(await database.read_asset_content(lg_path, "book.image")).toEqual(asset);

    fs.writeFileSync(source, f.pack());
    await service.apply_file_changes({
      ...req,
      replaces: [{ file_path: "book.image", source_path: source, inheritance_mode: "none" }],
      expectedSectionRevisions: await rev(),
    });
    expect((await database.get_all_items(lg_path)).every((i) => i.status !== "PROCESSED")).toBe(
      true,
    );
  });

  it("来源识别与预览/提交遵守 Godot 包顺序、支持扫描取消并校验目标路径", async () => {
    const { database, service, lg_path } = await create_service();
    const dir = project_path("mixed");
    fs.mkdirSync(dir);
    const txt = path.join(dir, "a.txt");
    const bin = path.join(dir, "b.bin");
    fs.writeFileSync(txt, "こんにちは");
    fs.writeFileSync(bin, "binary");
    expect(await service.inspect_sources([bin, dir])).toEqual([
      { source_path: bin, files: [], godot_packs: [], failures: [] },
      {
        source_path: dir,
        files: [{ path: txt, file_path: "mixed/a.txt", kind: "file", file_type: "TXT" }],
        godot_packs: [],
        failures: [],
      },
    ]);
    for (const bad of [
      { source_path: dir, file_path: "other/a.txt" },
      { source_path: txt, file_path: "other/a.json" },
      { source_path: txt, file_path: "CON/a.txt" },
    ]) {
      await expect(service.inspect_file_create(bad)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }

    // 扫描响应取消
    const ac = new AbortController();
    const reason = new Error("stop inspection");
    vi.spyOn(FileFormatService.prototype, "collect_source_file_entries").mockImplementationOnce(
      async (_p, sig) => {
        ac.abort(reason);
        sig!.throwIfAborted();
        return [];
      },
    );
    await expect(service.inspect_sources([txt], undefined, ac.signal)).rejects.toBe(reason);

    // Godot 外部包顺序预览、残缺顺序拒绝、正确顺序准备并报告目录变化
    const game = project_path("godot-game");
    fs.mkdirSync(game);
    for (const [name, text] of [
      ["game.pck", "base"],
      ["patch.pck", "patch"],
    ] as const) {
      fs.writeFileSync(
        path.join(game, name),
        godot_pack_fixture(new Map([...create_godot_fixture(), ["main.gd", Buffer.from(text)]])),
      );
    }
    const preview = await service.preview_import_files({ source_paths: [game] });
    expect(preview.godot_packs?.[0]?.external_pcks).toEqual(["game.pck", "patch.pck"]);
    expect(fs.readdirSync(game).sort()).toEqual(["game.pck", "patch.pck"]);
    await expect(
      service.import_files({
        files: preview.files!.map(({ source_path, file_path }) => ({ source_path, file_path })),
        expected_section_revisions: { files: 0, items: 0 },
        conflict_action: "replace",
        godot_pack_orders: [{ game_root: game, ordered_pcks: ["patch.pck"] }],
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    const applied = await service.apply_file_changes({
      projectPath: lg_path,
      source: "agent_workspace_apply",
      expectedSectionRevisions: { files: 0 },
      revisionSections: ["files"],
      creates: [
        {
          source_path: game,
          godot_pack_orders: [{ game_root: game, ordered_pcks: ["patch.pck", "game.pck"] }],
        },
      ],
      updates: [],
      deletes: [],
      signal: new AbortController().signal,
    });
    expect(applied).toMatchObject({ kind: "applied", directory_changes: [game] });
    expect(fs.readFileSync(path.join(game, "main.gd"), "utf8")).toBe("base");
    expect(await database.get_all_asset_records(lg_path)).toMatchObject([
      { path: "godot-game.godot", file_type: "GODOT" },
    ]);
  });

  it("工作台与 Agent 添加文件同事务追加工程知识；准备后失败保留目录变化；提交同步失败报告已保存资产", async () => {
    const { database, service, lg_path } = await create_service();
    const source = project_path("source.txt");
    fs.writeFileSync(source, "こんにちは");
    await service.import_files({
      source_paths: [temp_dir],
      files: [{ source_path: source, file_path: "source.txt" }],
      conflict_action: "skip",
      expected_section_revisions: { files: 0, items: 0 },
    });
    const before = (await database.read_knowledge(lg_path))!;
    expect(before).toContain(temp_dir);
    await service.apply_file_changes({
      projectPath: lg_path,
      source: "agent_workspace_apply",
      sourcePaths: [source],
      expectedSectionRevisions: { files: 1 },
      revisionSections: ["files"],
      creates: [{ source_path: source }],
      updates: [],
      deletes: ["source.txt"],
      signal: new AbortController().signal,
    });
    const after = (await database.read_knowledge(lg_path))!;
    expect(after.startsWith(before)).toBe(true);
    expect(after).toContain(source);

    // 准备阶段中途失败保留 directory_changes 且不写资产
    const second = project_path("second.txt");
    fs.writeFileSync(second, "こんにちは");
    const ac = new AbortController();
    vi.spyOn(FileFormatService.prototype, "prepare_source")
      .mockResolvedValueOnce({
        content: Buffer.from("こんにちは"),
        directory_changed: true,
        diagnostics: [],
      })
      .mockImplementationOnce(async () => {
        ac.abort();
        throw new Error("shutdown");
      });
    await expect(
      service.apply_file_changes({
        projectPath: lg_path,
        source: "test",
        expectedSectionRevisions: { files: 2 },
        revisionSections: ["files"],
        creates: [
          { source_path: source, file_path: "f1.txt" },
          { source_path: second, file_path: "f2.txt" },
        ],
        updates: [],
        deletes: [],
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({
      public_details: { source_operation: { directory_changes: [source] } },
    });
    expect(await database.get_asset_count(lg_path)).toBe(1);

    // 已提交但同步发布失败保留资产并在错误中报告 saved_assets
    const s2 = await create_service(() => {
      throw new Error("publish failed");
    });
    await expect(
      s2.service.apply_file_changes({
        projectPath: s2.lg_path,
        source: "test",
        expectedSectionRevisions: { files: 0 },
        revisionSections: ["files"],
        creates: [{ source_path: source }],
        updates: [],
        deletes: [],
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true, source_operation: { saved_assets: 1 } },
    });
    expect(await s2.database.get_asset_count(s2.lg_path)).toBe(1);
  });

  it("文件重置按资产完整重建、拒绝陈旧修订、空/坏资产清除旧条目，工程关闭中断提交", async () => {
    const { database, service, runtime_gate, lg_path } = await create_service();
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, "a.txt", Buffer.from("新正文"), "TXT", 0);
      w.add_asset(lg_path, "b.txt", Buffer.from("保留"), "TXT", 1);
      w.add_asset(lg_path, "empty.txt", Buffer.from(""), "TXT", 2);
      w.set_items(lg_path, [
        create_persistent_item({
          item_id: 10,
          file_path: "a.txt",
          src: "旧",
          dst: "旧译",
          status: "PROCESSED",
        }),
        create_persistent_item({
          item_id: 11,
          file_path: "b.txt",
          src: "保留",
          dst: "保留译",
          status: "PROCESSED",
        }),
        create_persistent_item({
          item_id: 12,
          file_path: "empty.txt",
          src: "空旧",
          dst: "空译",
          status: "PROCESSED",
        }),
      ]);
    });

    await expect(
      service.reset_files({
        file_paths: ["a.txt"],
        expected_section_revisions: { files: 1, items: 0 },
      }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });

    await service.reset_files({
      file_paths: ["a.txt", "empty.txt"],
      expected_section_revisions: { files: 0, items: 0 },
    });
    const items = await database.get_all_items(lg_path);
    expect(items.map((i) => [i.file_path, i.src, i.dst])).toEqual([
      ["b.txt", "保留", "保留译"],
      ["a.txt", "新正文", ""],
    ]);

    // 解析结束后工程关闭拒绝写入并保留旧事实
    const snapshot = await database.get_all_items(lg_path);
    let stopping: Promise<void> | undefined;
    const orig_parse = FileFormatService.prototype.parse_asset;
    vi.spyOn(FileFormatService.prototype, "parse_asset").mockImplementationOnce(async function (
      this: FileFormatService,
      ...args
    ) {
      const r = await orig_parse.apply(this, args);
      stopping = runtime_gate.stop_project_writes();
      return r;
    });
    await expect(
      service.reset_files({
        file_paths: ["a.txt"],
        expected_section_revisions: { files: 0, items: 1 },
      }),
    ).rejects.toMatchObject({ code: "runtime.disposed" });
    await stopping;
    expect(await database.get_all_items(lg_path)).toEqual(snapshot);
  });

  it("全部重置从库内快照重建（恢复 KVJSON 自带译文、支持条目数增减、缺失原稿资产保留旧条目）", async () => {
    const { database, service, lg_path, publish } = await create_service();
    const kv = JSON.stringify({ 翻訳済み: "源文件译文", 未翻訳: "" });
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, "missing.json", Buffer.from("{}"), "KVJSON", 0);
      w.add_asset(lg_path, "source.json", Buffer.from(kv), "KVJSON", 1);
      w.add_asset(lg_path, "lines.txt", Buffer.from("一\n二\n三"), "TXT", 2);
      w.set_items(lg_path, [
        create_persistent_item({
          item_id: 50,
          file_path: "missing.json",
          src: "保",
          dst: "保留",
          status: "PROCESSED",
          file_type: "KVJSON",
        }),
        create_persistent_item({
          item_id: 51,
          file_path: "source.json",
          src: "翻訳済み",
          dst: "改后",
          status: "PROCESSED",
          file_type: "KVJSON",
        }),
        create_persistent_item({
          item_id: 52,
          file_path: "lines.txt",
          src: "旧一行",
          dst: "旧",
          status: "PROCESSED",
        }),
      ]);
      w.set_meta(lg_path, "translation_extras", { total_line: 3, processed_line: 3 });
    });

    const orig_read = database.read_asset_content.bind(database);
    vi.spyOn(database, "read_asset_content").mockImplementation((proj, file) =>
      file === "missing.json" ? Promise.resolve(null) : orig_read(proj, file),
    );
    await service.reset_translation({ mode: "all" });

    const items = await database.get_all_items(lg_path);
    expect(items.map((i) => [i.file_path, i.src, i.dst, i.status])).toEqual([
      ["missing.json", "保", "保留", "PROCESSED"],
      ["source.json", "翻訳済み", "源文件译文", "PROCESSED"],
      ["source.json", "未翻訳", "", "NONE"],
      ["lines.txt", "一", "", "NONE"],
      ["lines.txt", "二", "", "NONE"],
      ["lines.txt", "三", "", "NONE"],
    ]);
    expect(await read_meta(database, lg_path, "translation_extras")).toEqual({
      total_line: 3,
      processed_line: 3,
    });
    expect((publish as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      source: "translation_reset",
      updatedSections: ["items"],
      items: { mode: "full" },
    });
  });

  it.each(["missing", "commit"] as const)(
    "全部重置在 %s 失败时回滚条目与元数据",
    async (failure) => {
      const { database, service, lg_path } = await create_service();
      await database.transaction(lg_path, (w) => {
        w.add_asset(lg_path, "a.txt", Buffer.from("新正文"), "TXT", 0);
        w.set_items(lg_path, [create_persistent_item({ dst: "已有译文", status: "PROCESSED" })]);
      });
      const before_items = await database.get_all_items(lg_path);
      const before_meta = await database.get_all_meta(lg_path);
      if (failure === "missing")
        vi.spyOn(database, "read_asset_content").mockResolvedValueOnce(null);
      else {
        const orig = ProjectDatabaseAccess.prototype.set_items;
        vi.spyOn(ProjectDatabaseAccess.prototype, "set_items").mockImplementationOnce(function (
          this: ProjectDatabaseAccess,
          ...args
        ) {
          orig.call(this, ...args);
          throw new Error("commit probe");
        });
      }
      await expect(service.reset_translation({ mode: "all" })).rejects.toThrow();
      expect(await database.get_all_items(lg_path)).toEqual(before_items);
      expect(await database.get_all_meta(lg_path)).toEqual(before_meta);
    },
  );

  it("工程设置更新：目标语言仅推 project，源语言与预过滤开关同事务重算条目，无变化跳过提交", async () => {
    const { database, service, lg_path, publish } = await create_service();
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, "a.json", Buffer.from("{}"), "KVJSON", 0);
      w.set_items(lg_path, [
        create_persistent_item({
          file_path: "a.json",
          file_type: "KVJSON",
          src: "Hello",
          status: "NONE",
        }),
      ]);
    });

    // 无变化不提交
    expect(await service.update_project_settings({ source_language: "ALL" })).toEqual({
      accepted: true,
      changes: [],
    });
    expect(publish).not.toHaveBeenCalled();

    // 仅目标语言变化不触动 items
    await service.update_project_settings({ target_language: "en" });
    expect((publish as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      updatedSections: ["project"],
      settings: { source_language: "ALL", target_language: "EN" },
    });
    expect(get_section_revision(await database.get_all_meta(lg_path), "items")).toBe(0);

    // 源语言与预过滤开关变更同事务重算 items
    await service.update_project_settings({ source_language: "EN", mtool_optimizer_enable: false });
    expect((publish as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      updatedSections: ["project", "items"],
      items: { mode: "full" },
    });
    await service.update_project_settings({ source_language: "JA" });
    expect((await database.get_all_items(lg_path)).map((i) => i.status)).toEqual([
      "LANGUAGE_SKIPPED",
    ]);
    expect(await service.update_project_settings({ mtool_optimizer_enable: false })).toEqual({
      accepted: true,
      changes: [],
    });
  });

  it("工程设置写入失败回滚全部改动，提交后通知失败保留设置并要求重载", async () => {
    const { database, service, lg_path, publish } = await create_service();
    await database.transaction(lg_path, (w) =>
      w.set_items(lg_path, [create_persistent_item({ src: "Hello" })]),
    );
    vi.spyOn(ProjectDatabaseAccess.prototype, "upsert_meta_entries").mockImplementationOnce(() => {
      throw new Error("meta write failed");
    });
    await expect(
      service.update_project_settings({ source_language: "EN", mtool_optimizer_enable: false }),
    ).rejects.toThrow("meta write failed");
    expect(await read_meta(database, lg_path, "source_language")).toBeNull();
    expect(publish).not.toHaveBeenCalled();

    const s2 = await create_service(() => {
      throw new Error("publish failed");
    });
    await expect(
      s2.service.update_project_settings({ target_language: "EN" }),
    ).rejects.toMatchObject({
      code: "data.committed_sync_failed",
    });
    expect(await s2.database.get_all_meta(s2.lg_path)).toMatchObject({
      target_language: "EN",
      "project_runtime_revision.project": 1,
    });
  });

  it("并发锁与门禁：运行中拒绝写入、解析窗口互斥并发结构写、事务失败后释放锁", async () => {
    const { database, service, runtime_gate, lg_path } = await create_service();
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, "a.txt", Buffer.from("新"), "TXT", 0);
      w.set_items(lg_path, [create_persistent_item({ src: "旧", dst: "old", row_number: 0 })]);
    });

    // 任务忙碌拒绝重置、设置和文件写入
    const lease = runtime_gate.begin_runtime("batch_translation");
    await expect(service.reset_translation({ mode: "all" })).rejects.toMatchObject({
      code: "runtime.busy",
    });
    await expect(
      service.update_project_settings({ mtool_optimizer_enable: false }),
    ).rejects.toMatchObject({
      code: "runtime.busy",
    });
    await expect(
      service.reorder_files({
        ordered_file_paths: ["a.txt"],
        expected_section_revisions: { files: 0 },
      }),
    ).rejects.toMatchObject({ code: "runtime.busy" });
    runtime_gate.finish_runtime(lease);

    // 解析窗口内拒绝另一段结构性写
    const { parse_started, release_parse } = pause_next_parse_asset();
    const pending = service.reset_translation({ mode: "all" });
    await parse_started;
    try {
      await expect(service.reset_translation({ mode: "all" })).rejects.toMatchObject({
        code: "runtime.busy",
      });
    } finally {
      release_parse();
    }
    await expect(pending).resolves.toMatchObject({ accepted: true });

    // 事务中途失败后释放写入锁，后续写入可正常完成
    const tx_fail = vi.spyOn(database, "transaction").mockRejectedValueOnce(new Error("事务失败"));
    await expect(
      service.reorder_files({
        ordered_file_paths: ["a.txt"],
        expected_section_revisions: { files: 0 },
      }),
    ).rejects.toThrow("事务失败");
    tx_fail.mockRestore();
    await expect(
      service.reorder_files({
        ordered_file_paths: ["a.txt"],
        expected_section_revisions: { files: 0 },
      }),
    ).resolves.toMatchObject({ accepted: true });
  });

  it("命令边界严格拒绝废弃参数与非法设置载荷且不改写数据", async () => {
    const { database, service, lg_path } = await create_service();
    const initial = [create_persistent_item({ dst: "old", status: "PROCESSED" })];
    await database.transaction(lg_path, (w) => {
      w.add_asset(lg_path, "a.txt", Buffer.from("原文"), "TXT");
      w.set_items(lg_path, initial);
    });

    const rejections = [
      () => service.reset_translation({ mode: "failed" }),
      () => service.reset_translation({ mode: "all", items: [], translation_extras: {} }),
      () => service.reset_translation({ mode: "all", expected_section_revisions: { items: 0 } }),
      () =>
        service.reset_files({
          file_paths: ["a.txt"],
          project_settings: { source_language: "EN" },
          expected_section_revisions: { items: 0 },
        }),
      () =>
        service.update_project_settings({ target_language: "EN", mtool_optimizer_enable: "false" }),
    ];
    for (const run of rejections)
      await expect(run()).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(await database.get_all_items(lg_path)).toEqual(initial);
    expect(await read_meta(database, lg_path, "target_language")).toBeNull();
  });
});
