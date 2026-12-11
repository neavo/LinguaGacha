import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";

import { create_item } from "../../domain/item";
import { read_json_string } from "../../domain/json";
import { default_native_fs } from "../../native/native-fs";
import { AppError } from "../../shared/error";
import { create_text_resolver } from "../../shared/i18n";
import { create_epub_fixture } from "../../test/epub-fixture";
import { image_fixture } from "../../test/image-fixture";
import { write_zip } from "../../test/zip-fixture";
import type { AppSettingService } from "../app/app-setting-service";
import type { ProjectDatabaseAccess } from "../database/database-operations";
import { ProjectDatabase } from "../database/database-operations";
import { ProjectOperationGate } from "../runtime-operation-gate";
import { EPUBFormat } from "./epub/epub-format";
import { FileFormatService } from "./file-format-service";
import { GenericFormat } from "./generic/generic-format";
import { GameDirectoryOperations } from "./shared/game/game-directory-operations";
import {
  TranslationFileGenerationService,
  type OutputFolderOpener,
} from "./translation-file-generation-service";

const MEDIA_MANIFEST = JSON.stringify({
  source: { path: "C:/media/movie.mp4", size: 1, mtime_ns: "1", track: 0, language: "JA" },
  duration: 2,
  video: { width: 1920, height: 1080 },
  speech: null,
  asr: null,
  text: [],
});

let temp_dir = "";
beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-file-generation-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

type AssetMap = Record<string, { content: Buffer; file_type: string }>;

function create_database(
  items: Array<Record<string, unknown>>,
  assets: AssetMap = Object.fromEntries(
    items.map((item) => [
      read_json_string(item.file_path),
      {
        content: Buffer.from(read_json_string(item.src)),
        file_type: read_json_string(item.file_type),
      },
    ]),
  ),
  meta: Record<string, unknown> = {},
): ProjectDatabase {
  return {
    get_all_meta: () => meta,
    async read<T>(_p: string, cb: (reader: ProjectDatabaseAccess) => T): Promise<T> {
      return cb(this as unknown as ProjectDatabaseAccess);
    },
    get_all_items: () => items,
    get_all_asset_records: () =>
      Object.entries(assets).map(([asset_path, asset], sort_order) => ({
        path: asset_path,
        sort_order,
        file_type: asset.file_type,
      })),
    read_asset_content: (_p: string, file_path: string) => assets[file_path]?.content ?? null,
  } as unknown as ProjectDatabase;
}

function create_generation_gate() {
  const gate = new ProjectOperationGate();
  return {
    run_project_write: gate.run_project_write.bind(gate),
    run_agent_project_write: async <T>(op: (signal: AbortSignal) => T | Promise<T>) => {
      const lease = gate.begin_runtime("agent");
      try {
        return await gate.run_agent_project_write(op);
      } finally {
        gate.finish_runtime(lease);
      }
    },
  };
}

function create_service(
  database: ProjectDatabase,
  options: {
    project_path?: string;
    gate?: ReturnType<typeof create_generation_gate> | ProjectOperationGate;
    setting?: {
      app_language?: string;
      output_folder_open_on_finish?: boolean;
      translation_save_mode?: "PROJECT" | "FIXED" | "MANUAL";
      translation_fixed_path?: string;
    };
    opener?: OutputFolderOpener;
    log_collector?: {
      info: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
      error: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
    };
  } = {},
): TranslationFileGenerationService {
  const setting_service = {
    read_setting: () => ({
      ...options.setting,
      app_language: options.setting?.app_language ?? "ZH",
      output_folder_open_on_finish: options.setting?.output_folder_open_on_finish ?? false,
    }),
  } as unknown as AppSettingService;
  return new TranslationFileGenerationService(
    options.gate ?? create_generation_gate(),
    { check_section_revisions: async () => {} },
    new GameDirectoryOperations(),
    database,
    setting_service,
    options.project_path ?? path.join(temp_dir, "demo.lg"),
    inject("appResources").fontsDirectory,
    options.opener ?? (async () => {}),
    options.log_collector,
  );
}

describe("TranslationFileGenerationService", () => {
  it("写回型资产在普通与 CLI 生成中被排除，Agent 暂存生成隔离输出各自写回快照", async () => {
    const project_path = path.join(temp_dir, "mixed.lg");
    const book = image_fixture(["completed", "duplicated"]);
    const cover = image_fixture(["cover"]);
    cover.book.pages[0]!.regions = [];
    cover.records.pop();

    const generic_records = [{ message: "こんにちは", locator: { offset: 2 } }];
    const generic_zip = Buffer.from(
      write_zip(
        new Map([
          ["items.json", JSON.stringify(generic_records)],
          ["tools/run.mjs", "throw 1"],
        ]),
      ),
    );
    const media_records = [{ ...generic_records[0], start: 0, end: 2, kind: "dialogue" }];
    const media_zip = Buffer.from(
      write_zip(
        new Map([
          ["media.json", MEDIA_MANIFEST],
          ["items.json", JSON.stringify(media_records)],
        ]),
      ),
    );
    const [generic_item] = await new GenericFormat().read_from_stream(generic_zip, "data.generic");
    const translated_generic = { ...generic_item!, status: "PROCESSED" as const, dst: "你好" };
    const image_items = book.records.map((r, row) =>
      create_item({
        id: row + 1,
        src: r.message,
        row,
        file_path: "book.image",
        file_type: "IMAGE",
        status: "PROCESSED",
        dst: row ? "第二处" : "第一处",
      }),
    );
    const service = create_service(
      create_database(
        [
          ...image_items,
          translated_generic,
          create_item({ ...translated_generic, file_path: "movie.media", file_type: "MEDIA" }),
          create_item({
            file_path: "native.txt",
            file_type: "TXT",
            src: "原文",
            dst: "译文",
            status: "PROCESSED",
          }),
        ],
        {
          "book.image": { content: Buffer.from(book.pack()), file_type: "IMAGE" },
          "cover.image": { content: Buffer.from(cover.pack()), file_type: "IMAGE" },
          "data.generic": { content: generic_zip, file_type: "GENERIC" },
          "movie.media": { content: media_zip, file_type: "MEDIA" },
          "empty.generic": {
            content: Buffer.from(write_zip(new Map([["items.json", "[]"]]))),
            file_type: "GENERIC",
          },
          "native.txt": { content: Buffer.from("原文"), file_type: "TXT" },
        },
      ),
      { project_path },
    );

    const excluded = ["book.image", "cover.image", "data.generic", "movie.media", "empty.generic"];
    const gui = await service.generate_files({
      expected_section_revisions: { files: 0 },
      project_path,
      output_directory: temp_dir,
    });
    expect(gui.excluded_files).toEqual(excluded);
    expect(fs.readdirSync(gui.output_path)).toEqual(["native.txt"]);
    expect(fs.readFileSync(path.join(gui.output_path, "native.txt"), "utf8")).toBe("译文");

    const cli = await service.generate_files_to_directory(path.join(temp_dir, "cli"));
    expect(cli.excluded_files).toEqual(excluded);
    expect(fs.readdirSync(cli.output_path).sort()).toEqual(["bilingual", "native.txt"]);

    const staging = await service.generate_staging_files(path.join(temp_dir, "agent"));
    expect(staging.excluded_files).toEqual([]);
    expect(staging.writeback!.files).toEqual(excluded);
    const dirs = [
      staging.output_path,
      staging.bilingual_output_path,
      staging.writeback!.input_path,
    ];
    expect(new Set(dirs).size).toBe(3);
    expect(new Set(dirs.map((d) => path.dirname(d)))).toEqual(
      new Set([path.join(temp_dir, "agent")]),
    );
    expect(fs.readdirSync(staging.output_path)).toEqual(["native.txt"]);
    expect(fs.readdirSync(path.join(staging.writeback!.input_path, "data.generic"))).toEqual([
      "items.json",
    ]);

    const read_json = (rel: string) =>
      JSON.parse(fs.readFileSync(path.join(staging.writeback!.input_path, rel), "utf8"));
    expect(read_json("cover.image/items.json")).toEqual([]);
    expect(read_json("book.image/items.json")).toEqual([
      { pageId: "completed", regionId: "text", output: "translated", text: "第一处" },
      { pageId: "duplicated", regionId: "text", output: "translated", text: "第二处" },
    ]);
    expect(read_json("data.generic/items.json")).toEqual([
      { ...generic_records[0], message: "你好" },
    ]);
    expect(read_json("movie.media/items.json")).toEqual([{ ...media_records[0], message: "你好" }]);
    expect(read_json("empty.generic/items.json")).toEqual([]);
  });

  it("空工程或仅含写回资产时直接拒绝且不创建输出目录", async () => {
    const empty_path = path.join(temp_dir, "empty.lg");
    const empty = create_service(create_database([]), { project_path: empty_path });
    for (const run of [
      () =>
        empty.generate_files({
          project_path: empty_path,
          expected_section_revisions: { files: 0 },
        }),
      () => empty.generate_files_to_directory(path.join(temp_dir, "cli")),
      () => empty.generate_staging_files(path.join(temp_dir, "agent")),
    ])
      await expect(run()).rejects.toMatchObject({ code: "project.no_files" });

    const wb_path = path.join(temp_dir, "agent-only.lg");
    const wb = create_service(
      create_database([], {
        "data.generic": { content: Buffer.alloc(0), file_type: "GENERIC" },
        "video.media": { content: Buffer.alloc(0), file_type: "MEDIA" },
        "book.image": { content: Buffer.alloc(0), file_type: "IMAGE" },
      }),
      { project_path: wb_path },
    );
    for (const run of [
      () => wb.generate_files({ project_path: wb_path, expected_section_revisions: { files: 0 } }),
      () => wb.generate_files_to_directory(path.join(temp_dir, "cli-2")),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "project.no_files",
        public_details: {
          reason: "no_generatable_files",
          excluded_files: ["data.generic", "video.media", "book.image"],
        },
      });
    }
    expect(fs.readdirSync(temp_dir)).toEqual([]);
  });

  it("生成持有工程独占范围，Agent 暂存生成必须归属当前回合", async () => {
    const gate = new ProjectOperationGate();
    const project_path = path.join(temp_dir, "locked.lg");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const db = create_database([
      { file_path: "a.txt", file_type: "TXT", src: "source", dst: "target", status: "PROCESSED" },
    ]);
    const orig_items = db.get_all_items.bind(db);
    vi.spyOn(db, "get_all_items").mockImplementationOnce(async (p) => {
      entered.resolve();
      await release.promise;
      return orig_items(p);
    });
    const service = create_service(db, { project_path, gate });
    const pending = service.generate_files({
      project_path,
      expected_section_revisions: { files: 0 },
    });
    try {
      await entered.promise;
      gate.finish_runtime(gate.begin_runtime("agent"));
      await expect(gate.run_project_write(() => {})).rejects.toMatchObject({
        code: "runtime.busy",
      });
    } finally {
      release.resolve();
      await pending;
    }

    await expect(
      service.generate_staging_files(path.join(temp_dir, "staging")),
    ).rejects.toMatchObject({ code: "runtime.busy" });
    const lease = gate.begin_runtime("agent");
    try {
      await expect(
        service.generate_staging_files(path.join(temp_dir, "staging")),
      ).resolves.toMatchObject({ accepted: true, excluded_files: [] });
    } finally {
      gate.finish_runtime(lease);
    }
  });

  it("双语目录按资产决定创建，多格式导出透传目标语言、保留零条目/已装补丁且不改原条目", async () => {
    const book = await create_epub_fixture("书籍正文");
    const book_items = await new EPUBFormat({ target_language: "ZH" }).read_from_stream(
      book,
      "book.epub",
    );
    const md_item = create_item({
      file_path: "notes.md",
      file_type: "MD_V2",
      src: "Title",
      dst: "标题",
      status: "PROCESSED",
    });
    const mixed_assets: AssetMap = {
      "novel.txt": { content: Buffer.from("小说"), file_type: "TXT" },
      "book.epub": { content: book, file_type: "EPUB" },
      "movie.srt": {
        content: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHello\n"),
        file_type: "SRT",
      },
      "notes.md": { content: Buffer.from("# Title\n"), file_type: "MD_V2" },
    };
    const mixed = await create_service(
      create_database(
        [
          ...book_items,
          create_item({
            file_path: "novel.txt",
            file_type: "TXT",
            src: "原文",
            dst: "译文",
            status: "PROCESSED",
          }),
          md_item,
        ],
        mixed_assets,
      ),
    ).generate_staging_files(path.join(temp_dir, "agent-mixed"));
    expect(fs.readdirSync(mixed.output_path).sort()).toEqual(Object.keys(mixed_assets).sort());
    expect(fs.readdirSync(mixed.bilingual_output_path).sort()).toEqual([
      "book.epub",
      "movie.srt",
      "novel.txt",
    ]);

    const mono_path = path.join(temp_dir, "mono.lg");
    const mono_service = create_service(
      create_database([md_item], { "notes.md": mixed_assets["notes.md"]! }),
      { project_path: mono_path },
    );
    const mono_gui = await mono_service.generate_files({
      project_path: mono_path,
      expected_section_revisions: { files: 0 },
      output_directory: temp_dir,
    });
    const mono_cli = await mono_service.generate_files_to_directory(
      path.join(temp_dir, "cli-mono"),
    );
    const mono_staging = await mono_service.generate_staging_files(
      path.join(temp_dir, "agent-mono"),
    );
    for (const mono of [mono_gui, mono_cli, mono_staging]) {
      expect(fs.readdirSync(mono.output_path)).toEqual(["notes.md"]);
      expect(fs.existsSync(mono.bilingual_output_path)).toBe(false);
    }

    // 透传项目目标语言、旧字幕不改原对象、零条目原样写出、保留游戏目录已有补丁。
    const vtt_content = Buffer.from(
      "WEBVTT\n\n00:00.000 --> 00:02.000\n<lang ja>こんにちは</lang>\n",
    );
    const vtt_parsed = await new FileFormatService(new GameDirectoryOperations(), {
      target_language: "ZH",
    }).parse_asset("sub.vtt", vtt_content, "VTT");
    const srt_time = "00:00:01,000 --> 00:00:02,000";
    const legacy = [
      {
        id: 4,
        row: 7,
        src: "原文",
        dst: "译文",
        status: "PROCESSED",
        file_type: "SRT",
        file_path: "old/sub.srt",
        extra_field: srt_time,
      },
    ];
    const legacy_before = structuredClone(legacy);
    const out_dir = path.join(temp_dir, "out");
    const installed_patch = path.join(out_dir, "game/custom/a.json");
    fs.mkdirSync(path.dirname(installed_patch), { recursive: true });
    fs.writeFileSync(installed_patch, "installed patch");
    const assets: AssetMap = {
      "sub.vtt": { content: vtt_content, file_type: "VTT" },
      "old/sub.srt": { content: Buffer.from(`7\n${srt_time}\n原文\n\n`), file_type: "SRT" },
      "empty.lrc": { content: Buffer.from("[offset:50]\n[00:01]\n"), file_type: "LRC" },
      "game.zip": {
        content: Buffer.from(write_zip(new Map([["data/System.json", "{}"]]))),
        file_type: "RPGMAKER_MV_MZ",
      },
    };
    const items: Array<Record<string, unknown>> = [
      ...vtt_parsed.items.map((item, i) => ({
        ...item,
        id: 10 + i,
        dst: "Hello",
        status: "PROCESSED",
      })),
      ...legacy,
    ];
    const res = await create_service(
      create_database(items, assets, { target_language: "EN" }),
    ).generate_files_to_directory(out_dir);
    expect(fs.readFileSync(path.join(res.output_path, "sub.vtt"), "utf8")).toContain(
      "<lang en>Hello</lang>",
    );
    expect(fs.readFileSync(path.join(res.output_path, "old/sub.srt"), "utf8")).toBe(
      `1\n${srt_time}\n译文\n\n`,
    );
    expect(legacy).toEqual(legacy_before);
    expect(
      fs.readFileSync(path.join(res.output_path, "empty.lrc")).equals(assets["empty.lrc"]!.content),
    ).toBe(true);
    expect(fs.readFileSync(installed_patch, "utf8")).toBe("installed patch");
  });

  it("GUI 校验请求、按界面语言命名避重、尝试打开输出目录，并验证三种保存模式与 CLI 规则", async () => {
    const project_path = path.join(temp_dir, "demo.lg");
    const dest = path.join(temp_dir, "destination");
    fs.mkdirSync(dest);
    fs.writeFileSync(project_path, "project");
    const db = create_database([
      {
        id: 1,
        src: "原文",
        dst: "Übersetzung",
        status: "PROCESSED",
        file_type: "TXT",
        file_path: "script.txt",
        row: 0,
      },
    ]);
    const read_meta = vi.spyOn(db, "get_all_meta");
    const opener = vi.fn<OutputFolderOpener>().mockResolvedValue(undefined);
    const log_collector = { info: vi.fn(), error: vi.fn() };
    const service = create_service(db, {
      project_path,
      setting: { app_language: "DE", output_folder_open_on_finish: true },
      opener,
      log_collector,
    });

    for (const invalid of [
      {},
      { project_path: "other", output_directory: dest },
      { project_path, expected_section_revisions: { files: 0 }, output_directory: "relative" },
      {
        project_path,
        expected_section_revisions: { files: 0 },
        output_directory: path.join(temp_dir, "missing"),
      },
      { project_path, expected_section_revisions: { files: 0 }, output_directory: project_path },
    ])
      await expect(service.generate_files(invalid)).rejects.toMatchObject({
        code: "translation.generation_failed",
      });
    expect(read_meta).not.toHaveBeenCalled();
    log_collector.info.mockClear();
    log_collector.error.mockClear();

    const de = create_text_resolver("de-DE");
    const def_t = path.join(dest, `demo_${de("app.translation_export.directory.translated")}`);
    const def_b = path.join(dest, `demo_${de("app.translation_export.directory.bilingual")}`);
    const req = { expected_section_revisions: { files: 0 }, project_path, output_directory: dest };
    const first = await service.generate_files(req);
    expect(first).toEqual({
      accepted: true,
      excluded_files: [],
      output_path: def_t,
      bilingual_output_path: def_b,
    });
    expect(fs.readFileSync(path.join(def_t, "script.txt"), "utf8")).toBe("Übersetzung");
    expect(fs.existsSync(path.join(def_b, "script.txt"))).toBe(true);
    expect(opener).toHaveBeenCalledExactlyOnceWith(def_t);
    expect(log_collector.info).toHaveBeenNthCalledWith(
      2,
      `${de("app.translation_export.log.succeeded")}\n${def_t}`,
      {
        source: "translation-generation",
      },
    );

    const open_error = new Error("open failed");
    opener.mockRejectedValueOnce(open_error);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
      const second = await service.generate_files(req);
      const third = await service.generate_files(req);
      expect(new Set([first.output_path, second.output_path, third.output_path]).size).toBe(3);
      expect(log_collector.error).toHaveBeenCalledExactlyOnceWith(
        de("app.translation_export.log.open_output_folder_failed"),
        { source: "translation-generation", error: open_error },
      );
    } finally {
      vi.useRealTimers();
    }

    // PROJECT / FIXED / MANUAL 保存模式、显式目录覆盖与 CLI 不触发 opener。
    const fixed = path.join(temp_dir, "fixed");
    const chosen = path.join(temp_dir, "chosen");
    fs.mkdirSync(fixed);
    fs.mkdirSync(chosen);
    for (const mode of ["PROJECT", "FIXED", "MANUAL"] as const) {
      const m_path = path.join(temp_dir, `${mode}.lg`);
      const m_svc = create_service(db, {
        project_path: m_path,
        setting: {
          translation_save_mode: mode,
          translation_fixed_path: fixed,
        },
      });
      const paths = m_svc.read_output_paths();
      expect(paths.manual).toBe(mode === "MANUAL");
      expect(path.dirname(paths.translated_path)).toBe(mode === "FIXED" ? fixed : temp_dir);
      expect(fs.existsSync(paths.translated_path)).toBe(false);
      expect(
        await m_svc.generate_files({
          expected_section_revisions: { files: 0 },
          project_path: m_path,
        }),
      ).toMatchObject({
        output_path: paths.translated_path,
        bilingual_output_path: paths.bilingual_path,
      });
    }
    const cli_opener = vi.fn<OutputFolderOpener>();
    const override_svc = create_service(db, {
      project_path,
      setting: { translation_save_mode: "MANUAL", output_folder_open_on_finish: true },
      opener: cli_opener,
    });
    const sel = override_svc.read_output_paths(chosen);
    expect(sel.manual).toBe(false);
    expect(
      await override_svc.generate_files({
        expected_section_revisions: { files: 0 },
        project_path,
        output_directory: chosen,
      }),
    ).toMatchObject({
      output_path: sel.translated_path,
      bilingual_output_path: sel.bilingual_path,
    });
    cli_opener.mockClear();
    const cli_dir = path.join(temp_dir, "cli-out");
    await expect(override_svc.generate_files_to_directory(cli_dir)).resolves.toEqual({
      accepted: true,
      excluded_files: [],
      output_path: cli_dir,
      bilingual_output_path: path.join(cli_dir, "bilingual"),
    });
    expect(cli_opener).not.toHaveBeenCalled();
  });

  it("写文件、建目录与业务错误失败时按契约报告并保留诊断上下文", async () => {
    const project_path = path.join(temp_dir, "demo.lg");
    const zh = create_text_resolver("zh-CN");
    for (const kind of ["gui-write", "directory-prepare", "business-error"] as const) {
      vi.restoreAllMocks();
      const db = create_database([
        {
          id: 1,
          src: "原文",
          dst: "译文",
          status: "PROCESSED",
          file_type: "TXT",
          file_path: "script.txt",
          row: 0,
        },
      ]);
      const log = { info: vi.fn(), error: vi.fn() };
      const err =
        kind === "business-error"
          ? new AppError("file.invalid_structure", { public_details: { file: "book.epub" } })
          : new Error("译文生成故障", { cause: new Error("底层原因") });
      const write_file = vi.spyOn(default_native_fs, "write_file");
      if (kind === "gui-write") write_file.mockRejectedValue(err);
      if (kind === "directory-prepare")
        vi.spyOn(default_native_fs, "make_dir").mockImplementation(() => {
          throw err;
        });
      if (kind === "business-error")
        vi.spyOn(db, "get_all_items").mockImplementation(() => {
          throw err;
        });

      const svc = create_service(db, { project_path, log_collector: log });
      const run =
        kind === "directory-prepare"
          ? svc.generate_staging_files(path.join(temp_dir, "out"))
          : svc.generate_files({
              expected_section_revisions: { files: 0 },
              project_path,
              output_directory: temp_dir,
            });
      if (kind === "business-error") {
        await expect(run).rejects.toBe(err);
        continue;
      }
      await expect(run).rejects.toMatchObject({
        code: "translation.generation_failed",
        cause: err,
      });
      expect(log.error).toHaveBeenCalledExactlyOnceWith(
        { kind: "text", text: `${zh("app.translation_export.log.failed")}\n${err.message}` },
        { source: "translation-generation", error: err },
      );
      expect(log.info).toHaveBeenCalledExactlyOnceWith(zh("app.translation_export.log.started"), {
        source: "translation-generation",
        console_group_end: false,
      });
      if (kind === "directory-prepare") expect(write_file).not.toHaveBeenCalled();
    }
  });
});
