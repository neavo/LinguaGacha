import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  compiled_fixture,
  compiled_nodes,
  compiled_slots,
  dictionary,
  object,
  opcode,
  strings_fixture,
  tuple,
} from "../../../test/renpy-fixture";
import { NativeFs } from "../../../native/native-fs";
import { GameFormat } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { create_renpy_adapter } from "./renpy-format";
import { pickle_string } from "./pickle";

it("独立语言包按真实槽位 ID 写对白，字符串冲突与无 ID 对白留在工作区", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-tl-"));
  const native = new NativeFs();
  const format = new GameFormat(
    new GameDirectoryOperations(),
    create_renpy_adapter({ target_language: "ZH", renpy: { mode: "tl", font: "none" } }),
    native,
  );
  const say = (what: string) =>
    object(
      "Say",
      dictionary({
        name: tuple(pickle_string("game/legacy.rpy"), opcode(0x4b, 1), opcode(0x4b, 5)),
        who: pickle_string("hero"),
        what: pickle_string(what),
        attributes: tuple(pickle_string("happy")),
        interact: opcode(0x89),
        with_: pickle_string("dissolve"),
      }),
    );
  const legacy = say("Legacy line");
  const voice = object(
    "UserStatement",
    dictionary({ line: pickle_string('voice "audio/01.ogg"') }),
  );
  const block = object(
    "Translate",
    dictionary({
      identifier: pickle_string("legacy_id"),
      block: tuple(voice, legacy),
    }),
  );
  const data = new Map([
    ["game/legacy.rpyc", compiled_slots([[legacy], [block]])],
    ["game/standalone.rpyc", compiled_nodes([say("Single slot")])],
    ["game/scene/modern.rpyc", compiled_fixture()],
    ["game/other.rpyc", compiled_fixture()],
    [
      "game/strings.rpyc",
      strings_fixture([{ language: null, old: "Lookup key", text: "Base text" }]),
    ],
  ]);
  const file = "demo.renpy";
  const metadata = Buffer.from(
    JSON.stringify({
      schema: "linguagacha-renpy-1",
      engine_version: "8.6.0",
      python_major: 3,
      old_substitutions: true,
      common: null,
    }),
  );
  const asset = await format.create_container(data, file, "", undefined, metadata);
  const { items, warnings } = await format.read_from_stream(asset, file);
  expect(warnings).toEqual([]);
  for (const item of items) {
    switch (item.src) {
      case "Legacy line":
        item.dst = "旧版 100%";
        break;
      case "Single slot":
        item.dst = "单槽";
        break;
      case "First line [lg_name].":
        item.dst = "现代 [lg_name]。";
        break;
      case "Raw Caption":
        item.dst = "首选 " + item.row;
        break;
      case "Program value":
        item.dst = "代码值";
        break;
      case "Base text":
        item.dst = "Translated text";
        break;
      default:
        continue;
    }
    item.status = "PROCESSED";
  }
  const translated = path.join(temp.path, "translated");
  const context = {
    paths: { translated_path: translated, bilingual_path: path.join(temp.path, "bilingual") },
    writeback_path: path.join(temp.path, "writeback"),
    source_files: [{ path: file, file_type: "RENPY" }],
    asset_reader: () => Buffer.from(asset),
  };
  const reports = await format.write_to_path(items, context);
  const game = path.join(translated, "demo/game");
  expect(native.exists(path.join(game, "legacy.rpyc"))).toBe(false);
  const legacy_file = "game/tl/schinese/legacy.rpy";
  expect(native.read_text_file(path.join(translated, "demo", legacy_file))).toContain(
    'translate schinese legacy_id:\n    voice "audio/01.ogg"\n    hero happy "旧版 100%%" nointeract with dissolve',
  );
  const modern = path.join(game, "tl/schinese/scene/modern.rpy");
  expect(native.read_text_file(modern)).toContain("translate schinese first_line:");
  expect(native.exists(path.join(game, "tl/schinese/other.rpy"))).toBe(false);
  const strings = native.read_text_file(path.join(game, "tl/schinese/zz_lg_strings.rpy"));
  expect(strings).toContain('old "Lookup key"\n    new "Translated text"');
  expect(strings).not.toContain("Raw Caption");
  const report = reports[0]!;
  expect(report).toEqual({
    file_path: file,
    report_path: path.join(temp.path, "writeback", file, "renpy_tl_report.json"),
  });
  expect(JSON.parse(native.read_text_file(report.report_path))).toMatchObject({
    stats: { say_blocks: 2, conflicts: 1, unmapped_code: 2, missing_say_identifiers: 1 },
    conflicts: [{ key: "Raw Caption", kind: "string" }],
    skipped_say: [{ file: "game/standalone.rpyc", reason: "missing_identifier" }],
  });
  const occupied = await format.create_container(
    data,
    file,
    "game/tl/schinese/voice.ogg",
    undefined,
    metadata,
  );
  await expect(
    format.write_to_path([], {
      ...context,
      asset_reader: () => Buffer.from(occupied),
    }),
  ).rejects.toThrow("language directory already exists");
});
