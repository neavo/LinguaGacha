import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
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
import { NativeFs } from "../../../native/native-fs";
import { GameFormat } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { create_renpy_adapter } from "./renpy-format";
import { pickle_string } from "./pickle";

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
    dictionary({
      identifier: pickle_string("legacy_id"),
      block: tuple(voice, legacy),
    }),
  );
  // 同身份对白在槽位 2 同时存在 TranslateSay 与无 ID Say 副本时，不应误报 missing_identifier。
  const shared_say_slot1 = say("Shared caption", 9);
  const shared_translate_say = object(
    "TranslateSay",
    dictionary({
      name: tuple(pickle_string("game/legacy.rpy"), opcode(0x4b, 1), opcode(0x4b, 9)),
      identifier: pickle_string("shared_caption_id"),
      who: pickle_string("hero"),
      what: pickle_string("Shared caption"),
    }),
  );
  const shared_say_copy = say("Shared caption", 9);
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
        [legacy, shared_say_slot1],
        [block, shared_translate_say, shared_say_copy],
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
  let raw_caption_seen = 0;
  let shared_key_seen = 0;
  for (const item of items) {
    switch (item.src) {
      case "Legacy line":
        item.dst = "旧版 100%";
        break;
      case "Shared caption":
        item.dst = "共享标题";
        break;
      case "Single slot":
        item.dst = "单槽";
        break;
      case "First line [lg_name].":
        item.dst = "现代 [lg_name]。";
        break;
      case "Raw Caption":
        // 前两次译为「常规标题」，第 3 次（若有）或不同译文验证高频保底。
        item.dst = raw_caption_seen++ === 0 ? "常用标题" : "备选标题";
        break;
      case "Program value":
        item.dst = "代码值";
        break;
      case "Base text":
        item.dst = "基础译文";
        break;
      case "Dynamic say":
        item.dst = "动态对白";
        break;
      case "Journal updated: %s":
        item.dst = "日志已更新：%s";
        break;
      case "History entry":
        item.dst = "历史记录条目";
        break;
      case "Assigned story":
        item.dst = "变量剧情";
        break;
      case "Saved %s":
        item.dst = "已保存 %s";
        break;
      case "Sound: ":
        item.dst = "音效：";
        break;
      case "Shared key":
        // 第 1 处来自标准 display（ui.textbutton），第 2 处来自静态 code（alt_label）。
        item.dst = shared_key_seen++ === 0 ? "标准按钮译文" : "代码异译";
        break;
      case 'f"Move to {slot}"':
        item.dst = 'f"移动至 {slot}"';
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
  const legacy_content = native.read_text_file(path.join(translated, "demo", legacy_file));
  expect(legacy_content).toContain(
    'translate schinese legacy_id:\n    voice "audio/01.ogg"\n    hero happy "旧版 100%%" nointeract with dissolve',
  );
  expect(legacy_content).toContain('translate schinese shared_caption_id:\n    hero "共享标题"');
  const modern = path.join(game, "tl/schinese/scene/modern.rpy");
  expect(native.read_text_file(modern)).toContain("translate schinese first_line:");
  expect(native.exists(path.join(game, "tl/schinese/other.rpy"))).toBe(false);

  const strings = native.read_text_file(path.join(game, "tl/schinese/zz_lg_strings.rpy"));
  // 字符串表全部输出明文 UTF-8，绝不出现中文的 \uXXXX 转义。
  expect(strings).not.toMatch(/\\u[4-9a-f]/iu);
  expect(strings).toContain('old "Lookup key"\n    new "基础译文"');
  // 冲突默认按高频/首次保底写入。
  expect(strings).toContain('old "Raw Caption"\n    new "常用标题"');
  // Python renpy.say 与静态 code 均进入标准字符串表。
  expect(strings).toContain('old "Dynamic say"\n    new "动态对白"');
  expect(strings).toContain('old "Program value"\n    new "代码值"');
  expect(strings).toContain('old "Assigned story"\n    new "变量剧情"');
  expect(strings).toContain('old "Journal updated: %s"\n    new "日志已更新：%s"');
  expect(strings).toContain('old "History entry"\n    new "历史记录条目"');
  // 标准来源与静态 code 同键异译时，基线保留标准来源译文，同时在 conflicts 中完整暴露。
  expect(strings).toContain('old "Shared key"\n    new "标准按钮译文"');

  const report = reports[0]!;
  expect(report).toEqual({
    file_path: file,
    report_path: path.join(temp.path, "writeback", file, "renpy_tl_report.json"),
  });
  const parsed = JSON.parse(native.read_text_file(report.report_path));
  expect(parsed).toMatchObject({
    stats: {
      say_blocks: 3,
      conflicts: 2,
      source_items: 1,
      missing_say_identifiers: 1,
    },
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
        count: 1,
      }),
      expect.objectContaining({
        pattern: "call:narrator.add_history(what=)",
        kind: "display_bypassed",
        in_strings: true,
        count: 1,
      }),
      expect.objectContaining({
        pattern: "assign:custom1",
        kind: "code_in_strings",
        in_strings: true,
        count: 1,
      }),
      expect.objectContaining({
        pattern: "assign:notice(%)",
        kind: "code_in_strings",
        in_strings: true,
        count: 1,
      }),
      expect.objectContaining({
        pattern: "call:s_notify(+)",
        kind: "code_in_strings",
        in_strings: true,
        count: 1,
      }),
      expect.objectContaining({
        pattern: "f-string",
        kind: "source",
        in_strings: false,
        count: 1,
      }),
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
    format.write_to_path([], {
      ...context,
      asset_reader: () => Buffer.from(occupied),
    }),
  ).rejects.toThrow("language directory already exists");
});
