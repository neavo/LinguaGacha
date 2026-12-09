import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import {
  code_fixture,
  compiled_fixture,
  compiled_nodes,
  compiled_slots,
  dictionary,
  object,
  opcode,
  strings_fixture,
  tuple,
} from "../../../test/renpy-fixture";
import { GameFormat } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { pickle_string } from "./pickle";
import { create_renpy_adapter } from "./renpy-format";

it("独立语言包输出明文 UTF-8、并入静态代码字符串、按高频保底冲突并生成聚合接线地图", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-tl-"));
  const native = new NativeFs();
  const format = new GameFormat(
    new GameDirectoryOperations(),
    create_renpy_adapter({ target_language: "ZH", renpy: { mode: "tl", font: "none" } }),
    native,
  );
  const say = (what: string, serial = 5) =>
    object(
      "Say",
      dictionary({
        name: tuple(pickle_string("game/legacy.rpy"), opcode(0x4b, 1), opcode(0x4b, serial)),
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
    dictionary({ identifier: pickle_string("legacy_id"), block: tuple(voice, legacy) }),
  );
  const shared_ts = object(
    "TranslateSay",
    dictionary({
      name: tuple(pickle_string("game/legacy.rpy"), opcode(0x4b, 1), opcode(0x4b, 9)),
      identifier: pickle_string("shared_caption_id"),
      who: pickle_string("hero"),
      what: pickle_string("Shared caption"),
    }),
  );
  const dynamic_script = code_fixture(
    [
      'renpy.say(hero, "Dynamic say")',
      'renpy.notify("Journal updated: %s" % quest_name)',
      'narrator.add_history(kind="nvl", who=None, what="History entry")',
      'custom1 = "Assigned story"',
      'notice = "Saved %s" % slot_name',
      's_notify("Sound: " + desc)',
      'ui.textbutton("Shared key", action=None)',
      'alt_label = "Shared key"',
      'tooltip_text = f"Move to {slot}"',
    ].join("\n"),
  );
  const data = new Map([
    [
      "game/legacy.rpyc",
      compiled_slots([
        [legacy, say("Shared caption", 9)],
        [block, shared_ts, say("Shared caption", 9)],
      ]),
    ],
    ["game/standalone.rpyc", compiled_nodes([say("Single slot")])],
    ["game/scene/modern.rpyc", compiled_fixture()],
    ["game/other.rpyc", compiled_fixture()],
    ["game/dynamic.rpyc", dynamic_script],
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

  const translations: Record<string, string | string[]> = {
    "Legacy line": "旧版 100%",
    "Shared caption": "共享标题",
    "Single slot": "单槽",
    "First line [lg_name].": "现代 [lg_name]。",
    "Raw Caption": ["常用标题", "备选标题"],
    "Program value": "代码值",
    "Base text": "基础译文",
    "Dynamic say": "动态对白",
    "Journal updated: %s": "日志已更新：%s",
    "History entry": "历史记录条目",
    "Assigned story": "变量剧情",
    "Saved %s": "已保存 %s",
    "Sound: ": "音效：",
    "Shared key": ["标准按钮译文", "代码异译"],
    'f"Move to {slot}"': 'f"移动至 {slot}"',
  };
  const seen = new Map<string, number>();
  for (const item of items) {
    const spec = translations[item.src];
    if (!spec) continue;
    const count = seen.get(item.src) ?? 0;
    seen.set(item.src, count + 1);
    item.dst = Array.isArray(spec) ? (spec[count] ?? spec[0]!) : spec;
    item.status = "PROCESSED";
  }

  const translated = path.join(temp.path, "translated");
  const context = {
    paths: { translated_path: translated, bilingual_path: path.join(temp.path, "bilingual") },
    writeback_path: path.join(temp.path, "writeback"),
    source_files: [{ path: file, file_type: "RENPY" }],
    asset_reader: () => Buffer.from(asset),
  };
  const [report] = await format.write_to_path(items, context);
  const game = path.join(translated, "demo/game");
  expect(native.exists(path.join(game, "legacy.rpyc"))).toBe(false);
  const legacy_content = native.read_text_file(path.join(game, "tl/schinese/legacy.rpy"));
  expect(legacy_content).toContain(
    'translate schinese legacy_id:\n    voice "audio/01.ogg"\n    hero happy "旧版 100%%" nointeract with dissolve',
  );
  expect(legacy_content).toContain('translate schinese shared_caption_id:\n    hero "共享标题"');
  expect(native.read_text_file(path.join(game, "tl/schinese/scene/modern.rpy"))).toContain(
    "translate schinese first_line:",
  );
  expect(native.exists(path.join(game, "tl/schinese/other.rpy"))).toBe(false);

  const strings = native.read_text_file(path.join(game, "tl/schinese/zz_lg_strings.rpy"));
  expect(strings).not.toMatch(/\\u[4-9a-f]/iu);
  for (const [o, n] of [
    ["Lookup key", "基础译文"],
    ["Raw Caption", "常用标题"],
    ["Dynamic say", "动态对白"],
    ["Program value", "代码值"],
    ["Assigned story", "变量剧情"],
    ["Journal updated: %s", "日志已更新：%s"],
    ["History entry", "历史记录条目"],
    ["Shared key", "标准按钮译文"],
  ])
    expect(strings).toContain(`old "${o}"\n    new "${n}"`);

  expect(report).toEqual({
    file_path: file,
    report_path: path.join(temp.path, "writeback", file, "renpy_tl_report.json"),
  });
  const parsed = JSON.parse(native.read_text_file(report!.report_path));
  expect(parsed).toMatchObject({
    stats: { say_blocks: 3, conflicts: 2, source_items: 1, missing_say_identifiers: 1 },
    conflicts: [
      { key: "Raw Caption", kind: "string", selected: "常用标题" },
      {
        key: "Shared key",
        kind: "string",
        selected: "标准按钮译文",
        candidates: expect.arrayContaining([
          expect.objectContaining({ dst: "标准按钮译文", count: 1 }),
          expect.objectContaining({ dst: "代码异译", count: 1 }),
        ]),
      },
    ],
    skipped_say: [{ file: "game/standalone.rpyc", reason: "missing_identifier" }],
    source_items: [{ file: "game/dynamic.rpyc", src: 'f"Move to {slot}"' }],
  });
  expect(parsed.wiring_groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        pattern: "call:renpy.notify(%)",
        kind: "display_bypassed",
        in_strings: true,
      }),
      expect.objectContaining({
        pattern: "call:narrator.add_history(what=)",
        kind: "display_bypassed",
        in_strings: true,
      }),
      expect.objectContaining({
        pattern: "assign:custom1",
        kind: "code_in_strings",
        in_strings: true,
      }),
      expect.objectContaining({
        pattern: "assign:notice(%)",
        kind: "code_in_strings",
        in_strings: true,
      }),
      expect.objectContaining({
        pattern: "call:s_notify(+)",
        kind: "code_in_strings",
        in_strings: true,
      }),
      expect.objectContaining({ pattern: "f-string", kind: "source", in_strings: false }),
    ]),
  );

  const occupied = await format.create_container(
    data,
    file,
    "game/tl/schinese/voice.ogg",
    undefined,
    metadata,
  );
  await expect(
    format.write_to_path([], { ...context, asset_reader: () => Buffer.from(occupied) }),
  ).rejects.toThrow("language directory already exists");
});
