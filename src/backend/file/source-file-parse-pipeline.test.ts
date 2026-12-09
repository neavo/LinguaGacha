import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { create_item } from "../../domain/item";
import { NativeFs } from "../../native/native-fs";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { create_renpy_fixture } from "../../test/renpy-fixture";
import { ruby_array } from "../../test/rgss-fixture";
import { wolf_files } from "../../test/wolf-fixture";
import { ProjectDatabase } from "../database/database-operations";
import { ProjectDataReader } from "../project/project-data-reader";
import { FileFormatService } from "./file-format-service";
import { encode } from "./rpgmaker-rgss/marshal";
import { read_game_container } from "./shared/game/format";
import { GameDirectoryOperations } from "./shared/game/game-directory-operations";
import { SourceFileParsePipeline } from "./source-file-parse-pipeline";

const create_format_service = (native?: NativeFs) =>
  new FileFormatService(new GameDirectoryOperations(), { target_language: "ZH" }, native);

describe("SourceFileParsePipeline", () => {
  it("五大游戏引擎只保存选定原稿，清单覆盖其余材料且忽略管理目录", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-native-source-"));
    const native = new NativeFs();
    const service = create_format_service(native);
    for (const engine of [
      "RPGMAKER_MV_MZ",
      "RPGMAKER_RGSS",
      "WOLFRPG",
      "GODOT",
      "RENPY",
    ] as const) {
      const root = path.join(temp.path, engine);
      const write = (n: string, b: string | Uint8Array) =>
        native.write_file_sync(path.join(root, n), b);
      if (engine === "RPGMAKER_MV_MZ") {
        write("www/data/System.json", "{");
        write("www/data/Custom.json", '{"text":"正式条目"}');
        write("www/js/rmmz_core.js", "");
      } else if (engine === "RPGMAKER_RGSS") {
        write("Game.ini", "[Game]\nScripts=Data/Scripts.rvdata2");
        write("Data/System.rvdata2", encode(ruby_array([])));
        write("Data/Scripts.rvdata2", encode(ruby_array([])));
      } else if (engine === "WOLFRPG") {
        for (const [n, b] of wolf_files()) write(n, b);
      } else if (engine === "GODOT") {
        write("game.pck", godot_pack_fixture(create_godot_fixture()));
      } else create_renpy_fixture(root);

      const prefix = engine === "RPGMAKER_MV_MZ" ? "www/" : engine === "RENPY" ? "game/" : "";
      const extra = [
        prefix + "custom/empty.TXT",
        prefix + "custom/broken.json",
        prefix + "custom/scenario.ks",
      ];
      for (const n of extra) write(n, "{");
      write("backup_lg/ignored.json", "{}");
      write("backup_lg_20261025_120000/ignored.txt", "ignored");
      if (engine === "RENPY") write("game/cache/ignored.json", "{}");
      if (engine === "GODOT") write(".godot/ignored.json", "{}");

      const draft = await new SourceFileParsePipeline(service).build_project_draft(
        await service.collect_source_file_entries([root]),
      );
      expect(draft.failures).toEqual([]);
      expect(draft.files).toHaveLength(1);
      const file = draft.files[0]!;
      expect(file.file_type).toBe(engine);
      const container = read_game_container(file.content, file.file_path, engine === "RENPY");
      const list = container.game_files!.contentSync().toString("utf8").split("\n");
      for (const n of extra) {
        expect(container.members.has(n)).toBe(false);
        expect(list).toContain(n);
      }
      if (engine === "RPGMAKER_MV_MZ") {
        expect(draft.items.some((i) => i.src === "正式条目")).toBe(true);
        expect(container.members.get("www/data/System.json")!.contentSync().toString("utf8")).toBe(
          "{",
        );
      }
    }
  });

  it("多格式经真实 .lg 重开保留文件身份、零条目导出、显式路径与多游戏混合去重", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-source-pipeline-"));
    const samples = [
      ["empty.txt", ""],
      ["object.json", "{}"],
      ["array.json", "[]"],
      ["empty.vtt", "WEBVTT\n\nNOTE structure\n"],
      ["empty.lrc", "[offset:50]\n[00:01]\n"],
      ["empty.ssa", "[Events]\n"],
      ["text.vtt", "WEBVTT\n\n00:00.000 --> 00:01.000\n<b>原文</b>尾文\n"],
      ["broken.json", "{"],
      ["noise.bin", "ignored"],
    ] as const;
    const paths = samples.map(([n, c]) => {
      const p = path.join(temp.path, n);
      fs.writeFileSync(p, c);
      return p;
    });
    const service = create_format_service();
    const pipeline = new SourceFileParsePipeline(service);
    const draft = await pipeline.build_project_draft(
      await service.collect_source_file_entries(paths),
    );
    expect(draft.files.map((f) => [f.file_path, f.file_type])).toEqual([
      ["empty.txt", "TXT"],
      ["object.json", "KVJSON"],
      ["array.json", "MESSAGEJSON"],
      ["empty.vtt", "VTT"],
      ["empty.lrc", "LRC"],
      ["empty.ssa", "ASS"],
      ["text.vtt", "VTT"],
      ["broken.json", "NONE"],
    ]);
    expect(draft.failures).toEqual([
      {
        source_path: path.join(temp.path, "broken.json"),
        file_path: "broken.json",
        error: expect.any(Error),
      },
    ]);

    const database = new ProjectDatabase("1.0.0");
    const project_path = path.join(temp.path, "project.lg");
    try {
      const valid = draft.files.filter((f) => f.file_type !== "NONE");
      await database.create_project(project_path, (db) => {
        for (const f of valid)
          db.add_asset(project_path, f.file_path, f.content, f.file_type, f.sort_index);
        db.set_items(project_path, draft.items);
      });
      const files = await database.read(project_path, (a) =>
        new ProjectDataReader(a).build_files_record_block(project_path),
      );
      expect(Object.values(files).map((f) => (f as { file_type: string }).file_type)).toEqual(
        valid.map((f) => f.file_type),
      );
      const items = (
        (await database.get_all_items(project_path)) as Array<Record<string, unknown>>
      ).map((i) => create_item(i));
      Object.assign(
        items.find((i) => i.src === "原文")!,
        { status: "PROCESSED", dst: "译文" },
      );
      const output = path.join(temp.path, "out");
      await service.write_items(items, {
        paths: { translated_path: output, bilingual_path: path.join(output, "bilingual") },
        source_files: valid.map((f) => ({ path: f.file_path, file_type: f.file_type })),
        asset_reader: (file) => database.read_asset_content(project_path, file),
      });
      expect(fs.readFileSync(path.join(output, "text.vtt"), "utf8")).toBe(
        "WEBVTT\n\n00:00.000 --> 00:01.000\n<b>译文</b>尾文\n",
      );
      expect(fs.readFileSync(path.join(output, "empty.lrc"), "utf8")).toBe(
        "[offset:50]\n[00:01]\n",
      );
    } finally {
      await database.close();
    }

    const explicit = await pipeline.parse_sources([
      {
        source_path: path.join(temp.path, "text.vtt"),
        file_path: "nested/target.vtt",
        file_type: "VTT",
        source: { kind: "file" },
      },
    ]);
    expect(explicit.file_drafts[0]).toMatchObject({ file_path: "nested/target.vtt" });
    expect(explicit.file_drafts[0]!.parsed_items.map((i) => i.file_path)).toEqual([
      "nested/target.vtt",
      "nested/target.vtt",
    ]);

    // 多游戏混合导入入口去重并按原目录名导出。
    const mixed = path.join(temp.path, "mixed");
    const roots = [path.join(mixed, "a/game.zip"), path.join(mixed, "b/other.zip")];
    roots.forEach((root, idx) => {
      const p = idx === 0 ? "" : "www";
      fs.mkdirSync(path.join(root, p, "data"), { recursive: true });
      fs.mkdirSync(path.join(root, p, "js"), { recursive: true });
      fs.writeFileSync(
        path.join(root, p, "data/System.json"),
        JSON.stringify({ currencyUnit: "游戏" + idx }),
      );
      fs.writeFileSync(path.join(root, p, "js/rmmz_core.js"), "");
      fs.writeFileSync(path.join(root, "Game.exe"), "");
    });
    fs.writeFileSync(path.join(mixed, "readme.txt"), "说明");
    const m_draft = await pipeline.build_project_draft(
      await service.collect_source_file_entries([
        path.join(roots[0]!, "data/System.json"),
        mixed,
        ...roots,
        path.join(roots[0]!, "Game.exe"),
      ]),
    );
    expect(m_draft.files.map((f) => [f.file_path, f.file_type])).toEqual([
      ["game.zip.rpgmaker", "RPGMAKER_MV_MZ"],
      ["other.zip.rpgmaker", "RPGMAKER_MV_MZ"],
      ["mixed\\readme.txt".replace("\\", path.sep), "TXT"],
    ]);
    for (const item of m_draft.items)
      Object.assign(item, { status: "PROCESSED", dst: item.src + "译" });
    const m_out = path.join(mixed, "out");
    await service.write_items(m_draft.items, {
      paths: { translated_path: m_out, bilingual_path: path.join(mixed, "bi") },
      source_files: m_draft.files.map((f) => ({ path: f.file_path, file_type: f.file_type })),
      asset_reader: (file) => Buffer.from(m_draft.files.find((e) => e.file_path === file)!.content),
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(m_out, "game.zip/data/System.json"), "utf8")),
    ).toEqual({ currencyUnit: "游戏0译" });
    expect(
      JSON.parse(fs.readFileSync(path.join(m_out, "other.zip/www/data/System.json"), "utf8")),
    ).toEqual({ currencyUnit: "游戏1译" });
  });

  it("取消传播不交付零条目草稿，准备阶段已解析结果直接消费", async () => {
    const service = create_format_service();
    const reason = new Error("cancel parse");
    for (const phase of ["before", "during"] as const) {
      const controller = new AbortController();
      const spy =
        phase === "during"
          ? vi.spyOn(service, "parse_asset").mockImplementationOnce(async () => {
              controller.abort(reason);
              throw reason;
            })
          : undefined;
      if (phase === "before") controller.abort(reason);
      await expect(
        new SourceFileParsePipeline(service).parse_asset_draft(
          {
            source_path: "source.txt",
            file_path: "saved.txt",
            file_type: "TXT",
            content: Buffer.from("原文"),
          },
          controller.signal,
        ),
      ).rejects.toBe(reason);
      spy?.mockRestore();
    }

    const content = Buffer.from("reliable original");
    const error = new Error("joint analysis failed");
    const item = create_item({ file_type: "RENPY", file_path: "game.renpy", row: 0, src: "原文" });
    for (const ok of [true, false]) {
      const parse_asset = vi.fn();
      const mock_svc = {
        prepare_source: async () => ({
          content,
          directory_changed: false,
          diagnostics: [],
          read: ok
            ? { ok: true, result: { file_type: "RENPY", items: [item] } }
            : { ok: false, error },
        }),
        parse_asset,
      } as unknown as FileFormatService;
      const res = await new SourceFileParsePipeline(mock_svc).parse_sources([
        {
          source: { kind: "failure", error: new Error("unused") },
          source_path: "game",
          file_path: "game.renpy",
          file_type: "RENPY",
        },
      ]);
      expect(parse_asset).not.toHaveBeenCalled();
      expect(res.file_drafts).toMatchObject([{ content, parsed_items: ok ? [item] : [] }]);
      expect(res.failures.map((f) => f.error)).toEqual(ok ? [] : [error]);
    }
  });
});
