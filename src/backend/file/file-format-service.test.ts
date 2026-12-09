import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import iconv from "iconv-lite";
import { describe, expect, it, vi } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { evb_fixture } from "../../test/evb-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { encrypted_media, MEDIA_KEY, png_fixture } from "../../test/media-fixture";
import { compiled_fixture, create_renpy_fixture, extract_fixture } from "../../test/renpy-fixture";
import { write_zip } from "../../test/zip-fixture";
import { FileFormatService } from "./file-format-service";
import { read_godot_metadata } from "./godot/item";
import { read_pack } from "./godot/pack";
import { read_resource } from "./godot/resource";
import { read_translation } from "./godot/translation";
import { read_renpy_metadata } from "./renpy/item";
import { read_renpy_format_metadata } from "./renpy/profile";
import { GAME_METADATA_MEMBER, read_game_container } from "./shared/game/format";
import { GameDirectoryOperations } from "./shared/game/game-directory-operations";

const create_service = (native?: NativeFs) =>
  new FileFormatService(new GameDirectoryOperations(native), { target_language: "ZH" }, native);

describe("FileFormatService", () => {
  it("按扩展名与 JSON 规则分发解析器，未知扩展名返回空并兼容历史 KVJSON", async () => {
    const service = create_service();
    for (const [file_path, content, expected] of [
      ["demo.txt", "甲", "TXT"],
      ["a.md", "正文", "MD_V2"],
      [
        "a.ass",
        "[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,字幕",
        "ASS",
      ],
      ["a.ssa", "[Events]\nDialogue: Marked=0,0:00:01.00,0:00:02.00,Default,,0,0,0,,字幕", "ASS"],
      ["a.srt", "1\n00:00:01,000 --> 00:00:02,000\n字幕\n", "SRT"],
      ["a.vtt", "WEBVTT\n\n00:00.000 --> 00:01.000\n字幕", "VTT"],
      ["a.lrc", "[00:01.00]字幕", "LRC"],
    ] as const) {
      expect(
        (await service.parse_asset(file_path, Buffer.from(content))).items.at(-1)?.file_type,
      ).toBe(expected);
    }
    expect(await service.parse_asset("a.bin", Buffer.from("bytes"))).toEqual({
      items: [],
      file_type: "NONE",
    });
    expect(
      await service.parse_asset(
        "legacy.json",
        iconv.encode(JSON.stringify({ café: "élève" }), "windows-1252"),
      ),
    ).toMatchObject({ file_type: "KVJSON", items: [{ src: "café", dst: "élève" }] });
    expect(
      await service.parse_asset("bom.json", Buffer.from('\uFEFF[{"name":"名","message":"正文"}]')),
    ).toMatchObject({ file_type: "MESSAGEJSON", items: [{ src: "正文" }] });

    const historical = Buffer.from('{"extra": NaN, "原文":"译文"}');
    await expect(service.parse_asset("new.json", historical)).rejects.toThrow(SyntaxError);
    expect(await service.parse_asset("saved.json", historical, "KVJSON")).toMatchObject({
      file_type: "KVJSON",
      items: [{ src: "原文", dst: "译文" }],
    });
    expect(
      await service.parse_asset("saved.json", Buffer.from('[{"message":"正文"}]'), "KVJSON"),
    ).toMatchObject({
      file_type: "KVJSON",
      items: [],
    });
    await expect(
      service.parse_asset("broken.json", Buffer.from("{"), "MESSAGEJSON"),
    ).rejects.toThrow(SyntaxError);
  });

  it("来源发现隔离单文件错误、重识游戏、校验包顺序，准备拒绝残留恢复并支持读失败重试", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-service-discover-"));
    const native = new NativeFs();
    const service = create_service(native);

    const bad = path.join(temp.path, "bad.exe");
    const good = path.join(temp.path, "nested/ok.txt");
    native.write_file_sync(bad, evb_fixture(new Map()).subarray(0, -1));
    native.write_file_sync(good, "text");
    const stat = native.stat.bind(native);
    const stat_spy = vi.spyOn(native, "stat").mockImplementation((f) => {
      if (f === bad) throw new Error("stat denied");
      return stat(f);
    });
    const guarded = await service.with_source_directories([bad, good], (s) =>
      service.collect_source_file_entries([bad, good], s),
    );
    stat_spy.mockRestore();
    expect(guarded.map(({ source, file_path }) => [source.kind, file_path])).toEqual([
      ["failure", "bad.exe"],
      ["file", "ok.txt"],
    ]);

    native.write_file_sync(
      bad,
      evb_fixture(
        new Map([
          ["data/System.json", Buffer.from("{}")],
          ["js/rmmz_core.js", Buffer.from("//")],
        ]),
      ),
    );
    expect(
      (await service.discover_import_sources([{ source_path: bad, file_path: "game.zip" }]))[0]!
        .source,
    ).toMatchObject({
      kind: "game",
      file_type: "RPGMAKER_MV_MZ",
      game: { root: temp.path, data_root: temp.path, executable: bad, engine: "mz" },
    });

    const godot_dir = path.join(temp.path, "godot");
    for (const [n, b] of create_godot_fixture()) native.write_file_sync(path.join(godot_dir, n), b);
    native.write_file_sync(
      path.join(godot_dir, "extra.pck"),
      godot_pack_fixture(create_godot_fixture()),
    );
    await expect(
      service.collect_source_file_entries([godot_dir], undefined, [
        { game_root: godot_dir, ordered_pcks: [] },
      ]),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { action: "refresh_godot_packs" },
    });
    expect(native.exists(path.join(godot_dir, "backup_lg"))).toBe(false);

    // 残留恢复材料拒绝准备；读失败保留已提交变更并允许重试。
    const root = path.join(temp.path, "rm");
    for (const [n, c] of [
      [
        "www/data/System.json",
        JSON.stringify({ hasEncryptedImages: true, encryptionKey: MEDIA_KEY }),
      ],
      ["www/data/Actors.json", "[]"],
      ["www/js/rpg_core.js", "//"],
      ["www/fonts/Main.ttf", "old font"],
      ["www/img/a.png_", encrypted_media(png_fixture())],
    ] as const)
      native.write_file_sync(path.join(root, n), c);
    native.write_file_sync(path.join(root, ".tmp/rollback/keep"), "recovery");
    const entry = (await service.collect_source_file_entries([root]))[0]!;
    await expect(service.prepare_source(entry)).rejects.toThrow("Unknown game recovery layout");
    fs.rmSync(path.join(root, ".tmp"), { recursive: true, force: true });

    const read = native.read_file.bind(native);
    const fail_read = vi.spyOn(native, "read_file").mockImplementation((f) => {
      if (f === path.join(root, "www/data/Actors.json")) throw new Error("read failure");
      return read(f);
    });
    await expect(service.prepare_source(entry)).resolves.toMatchObject({
      directory_changed: true,
      diagnostics: expect.arrayContaining([expect.objectContaining({ stage: "read" })]),
    });
    fail_read.mockRestore();
    expect(fs.readFileSync(path.join(root, "www/img/a.png")).equals(png_fixture())).toBe(true);
    expect(fs.existsSync(path.join(root, "www/img/a.png_"))).toBe(false);

    const asset = await service.prepare_source(
      (await service.collect_source_file_entries([root]))[0]!,
    );
    const { members, game_files } = read_game_container(asset.content, "game.zip");
    expect(game_files!.contentSync().toString("utf8").split("\n")).toContain("www/img/a.png");
    expect(members.get("www/data/System.json")!.contentSync().toString("utf8")).toContain(
      '"hasEncryptedImages":false',
    );
    expect([...members.keys()].some((n) => n.includes("fonts/"))).toBe(false);
    expect(fs.existsSync(path.join(root, "backup_lg"))).toBe(false);
  });

  it("Godot 端到端导入导出与局部成员/提交失败归档可靠原稿", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-service-"));
    const native = new NativeFs();
    const service = create_service(native);
    const root = path.join(temp.path, "game");
    native.write_file_sync(path.join(root, "game.pck"), godot_pack_fixture(create_godot_fixture()));

    const entry = (await service.collect_source_file_entries([root]))[0]!;
    const container = await service.prepare_source(entry);
    const parsed = await service.parse_asset(entry.file_path, container.content, entry.file_type);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.items.some((i) => FileFormatService.default_status(i) === "RULE_SKIPPED")).toBe(
      true,
    );
    const target = parsed.items.find(
      (i) => read_godot_metadata(i.extra_field).internal_file_path === "messages.translation",
    )!;
    const out = path.join(temp.path, "translated");
    await service.write_items([{ ...target, status: "PROCESSED", dst: "产品译文" }], {
      paths: { translated_path: out, bilingual_path: path.join(temp.path, "bilingual") },
      source_files: [{ path: entry.file_path, file_type: "GODOT" }],
      asset_reader: () => Buffer.from(container.content),
    });
    expect(
      read_translation(
        read_resource(fs.readFileSync(path.join(out, "game/messages.translation"))),
      ).slots.some((s) => s.text === "产品译文"),
    ).toBe(true);

    for (const failure of ["member", "commit"] as const) {
      const sub = path.join(temp.path, failure);
      const sub_pack = path.join(sub, "game.pck");
      native.write_file_sync(sub_pack, godot_pack_fixture(create_godot_fixture()));
      let spy: { mockRestore(): void } | undefined;
      if (failure === "member") {
        await using handle = await native.open_file(sub_pack, "r+");
        const member = (await read_pack(handle)).members.find((m) => m.name === "main.gdc")!;
        await handle.write(Buffer.from([255]), 0, 1, member.offset);
        native.write_file_sync(path.join(sub, "main.gdc"), "old loser");
      } else {
        const rename = native.rename.bind(native);
        spy = vi.spyOn(native, "rename").mockImplementation((from, to) => {
          if (from.includes(path.sep + "stage" + path.sep) && to.endsWith("project.binary"))
            throw new Error("commit failed");
          rename(from, to);
        });
      }
      const before = native.read_file(sub_pack);
      const prepared = await service
        .prepare_source((await service.collect_source_file_entries([sub]))[0]!)
        .finally(() => spy?.mockRestore());
      expect(prepared.directory_changed).toBe(false);
      expect(native.read_file(sub_pack).equals(before)).toBe(true);
      const result = read_game_container(prepared.content, "game.godot");
      expect(result.members.has("project.binary")).toBe(true);
      expect(result.members.has("main.gdc")).toBe(failure === "commit");
    }
  });

  it("Ren’Py 脚本/非脚本读取失败按真实依赖保留离线语义", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-partial-"));
    for (const failure of ["script", "unselected"] as const) {
      const sub = path.join(temp.path, failure);
      const root = path.join(sub, "game");
      const native = create_renpy_fixture(root);
      const service = create_service(native);
      const entry = (await service.collect_source_file_entries([root]))[0]!;
      const original = await service.prepare_source(entry);
      const orig_parsed = await service.parse_asset(entry.file_path, original.content, "RENPY");
      expect(original.read).toEqual({ ok: true, result: orig_parsed });
      const display = orig_parsed.items.find(
        (i) => read_renpy_metadata(i.extra_field).usage === "say",
      )!;

      const missing = path.join(root, "game", failure === "script" ? "missing.rpyc" : "notes.json");
      native.write_file_sync(missing, failure === "script" ? compiled_fixture() : "{}");
      const read = native.read_file.bind(native);
      const spy = vi.spyOn(native, "read_file").mockImplementation((f) => {
        if (f === missing) throw new Error("original unreadable");
        return read(f);
      });
      const prepared = await service.prepare_source(entry).finally(() => spy.mockRestore());
      expect(prepared.diagnostics).toEqual(
        failure === "script"
          ? [expect.objectContaining({ member: "game/" + path.basename(missing) })]
          : [],
      );
      fs.renameSync(root, path.join(sub, "offline"));
      const meta = read_renpy_format_metadata(
        read_game_container(prepared.content, entry.file_path, true)
          .input.get(GAME_METADATA_MEMBER)!
          .contentSync(),
      );
      const parsed = await service.parse_asset(entry.file_path, prepared.content, "RENPY");
      expect(prepared.read).toEqual({ ok: true, result: parsed });
      expect(parsed.items.some((i) => read_renpy_metadata(i.extra_field).usage === "say")).toBe(
        failure !== "script",
      );
      expect(meta.old_substitutions).toBe(true);

      const output = path.join(sub, "out");
      const ctx = {
        paths: { translated_path: output, bilingual_path: output },
        source_files: [{ path: entry.file_path, file_type: "RENPY" }],
        asset_reader: () => Buffer.from(prepared.content),
      };
      const write = service.write_items([{ ...display, status: "PROCESSED", dst: "译文" }], ctx);
      if (failure === "script") {
        await expect(write).rejects.toThrow("Incomplete Ren'Py string table");
        expect(meta.common).toBeNull();
        const code = parsed.items.find((i) => read_renpy_metadata(i.extra_field).usage === "code")!;
        await service.write_items([{ ...code, status: "PROCESSED", dst: "代码译文" }], ctx);
      } else await write;
      const script = native.read_file(
        path.join(output, entry.file_path.replace(/\.renpy$/u, ""), "game/script.rpyc"),
      );
      expect((await extract_fixture(script)).candidates).toContainEqual(
        expect.objectContaining({ text: failure === "script" ? "代码译文" : "译文" }),
      );
    }
  });

  it("写出冲突校验游戏独占目录，并按资产分流 MESSAGEJSON 与写回型 MEDIA", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-write-dispatch-"));
    const native = new NativeFs();
    const service = create_service(native);
    const write_spy = vi.spyOn(native, "write_file");
    await expect(
      service.write_items([], {
        paths: { translated_path: "out", bilingual_path: "bilingual" },
        source_files: [
          { path: "game.zip", file_type: "RPGMAKER_MV_MZ" },
          { path: "game/readme.txt", file_type: "TXT" },
        ],
        asset_reader: () => write_zip(new Map([["data/Actors.json", "[]"]])),
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(write_spy).not.toHaveBeenCalled();
    write_spy.mockRestore();

    const originals = new Map([
      ["empty.json", "[]"],
      ["nested/story.json", '[{"names":[123,"Alice","tail"],"message":"hello","voice":"001"}]'],
    ]);
    const [msg] = (
      await service.parse_asset(
        "nested/story.json",
        Buffer.from(originals.get("nested/story.json")!),
      )
    ).items;
    const paths = { translated_path: temp.path, bilingual_path: path.join(temp.path, "bilingual") };
    await service.write_items([{ ...msg!, status: "PROCESSED", dst: "你好", name_dst: "爱丽丝" }], {
      paths,
      source_files: [...originals.keys()].map((p) => ({ path: p, file_type: "MESSAGEJSON" })),
      asset_reader: (f) => Buffer.from(originals.get(f)!),
    });
    expect(JSON.parse(fs.readFileSync(path.join(temp.path, "empty.json"), "utf8"))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(temp.path, "nested/story.json"), "utf8"))).toEqual([
      { names: [123, "爱丽丝", "tail"], message: "你好", voice: "001" },
    ]);
    for (const [code, reader] of [
      ["file.not_found", () => null],
      ["file.invalid_structure", () => Buffer.from('[{"message":"changed"}]')],
    ] as const) {
      await expect(
        service.write_items([{ ...msg!, status: "PROCESSED", dst: "覆盖" }], {
          paths,
          source_files: [{ path: "nested/story.json", file_type: "MESSAGEJSON" }],
          asset_reader: reader,
        }),
      ).rejects.toMatchObject({ code, public_details: { file: "nested/story.json" } });
    }
    expect(
      JSON.parse(fs.readFileSync(path.join(temp.path, "nested/story.json"), "utf8"))[0].message,
    ).toBe("你好");

    const media_records = [{ message: "原文", start: 0, end: 2, kind: "dialogue" }];
    const media_zip = write_zip(
      new Map([
        [
          "media.json",
          JSON.stringify({
            source: { path: "C:/a.mp4", size: 1, mtime_ns: "1", track: 0, language: "JA" },
            duration: 2,
            video: { width: 1, height: 1 },
            speech: null,
            asr: null,
            text: [],
          }),
        ],
        ["items.json", JSON.stringify(media_records)],
      ]),
    );
    const parsed_media = await service.parse_asset("movie.media", media_zip);
    const media_out = path.join(temp.path, "media-translated");
    const writeback_path = path.join(temp.path, "writeback");
    await service.write_items(
      parsed_media.items.map((i) => ({ ...i, dst: "译文", status: "PROCESSED" })),
      {
        paths: { translated_path: media_out, bilingual_path: path.join(temp.path, "media-bi") },
        source_files: [{ path: "movie.media", file_type: "MEDIA" }],
        asset_reader: () => Buffer.from(media_zip),
        writeback_path,
      },
    );
    expect(fs.existsSync(media_out)).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(writeback_path, "movie.media/items.json"), "utf8")),
    ).toEqual([{ ...media_records[0], message: "译文" }]);
  });
});
