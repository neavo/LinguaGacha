import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import type { Item } from "../../../domain/item";
import { NativeFs } from "../../../native/native-fs";
import {
  code_fixture,
  compiled_fixture,
  compiled_nodes,
  compiled_slots,
  create_renpy_fixture,
  dictionary,
  extract_fixture,
  import_metadata,
  object,
  opcode,
  speaker_say,
  strings_fixture,
  tuple,
} from "../../../test/renpy-fixture";
import { GameFormat, GAME_METADATA_MEMBER } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { RENPY_LANGUAGE_FILE, RENPY_STRINGS_FILE, quote_renpy_string } from "./generated";
import { read_renpy_metadata } from "./item";
import { pickle_string } from "./pickle";
import { read_renpy_format_metadata } from "./profile";
import { create_renpy_adapter } from "./renpy-format";
import { collect_renpy_files, discover_renpy_source } from "./source";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const menu_node = (label: string) =>
  object(
    "Menu",
    dictionary({
      name: tuple(pickle_string("game/menu.rpy"), opcode(0x4b, 1), opcode(0x4b, 1)),
      items: tuple(tuple(pickle_string(label), pickle_string("True"), tuple())),
    }),
  );
const texts = async (bytes: Buffer, py2 = false) =>
  (await extract_fixture(bytes, py2)).candidates.map((c) => c.text);

async function import_fixture(root: string, native: ReturnType<typeof create_renpy_fixture>) {
  const game = (await discover_renpy_source(root, native))!;
  const data = collect_renpy_files(game, native);
  const format = new GameFormat(new GameDirectoryOperations(), create_renpy_adapter(), native);
  const asset = await format.create_container(
    data,
    "demo.renpy",
    [...data.keys()].join("\n"),
    undefined,
    await import_metadata(game, data, native),
  );
  const parsed = await format.read_from_stream(asset, "demo.renpy");
  const out = path.join(root, "out");
  const context = {
    paths: { translated_path: out, bilingual_path: out },
    source_files: [{ path: "demo.renpy", file_type: "RENPY" }],
    asset_reader: () => Buffer.from(asset),
  };
  return { format, ...parsed, context, data };
}

async function metadata_asset(
  members: ReadonlyMap<string, Buffer>,
  metadata: Readonly<Record<string, unknown>>,
) {
  const native = new NativeFs();
  const format = new GameFormat(new GameDirectoryOperations(), create_renpy_adapter(), native);
  const asset = await format.create_container(
    members,
    "demo.renpy",
    [...members.keys()].join("\n"),
    undefined,
    Buffer.from(
      JSON.stringify({
        schema: "linguagacha-renpy-1",
        engine_version: "test",
        python_major: 3,
        common: [],
        ...metadata,
      }),
    ),
  );
  const write = async (out: string, items: Item[]) => {
    await format.write_to_path(items, {
      paths: { translated_path: out, bilingual_path: out },
      source_files: [{ path: "demo.renpy", file_type: "RENPY" }],
      asset_reader: () => Buffer.from(asset),
    });
    return (name: string) => native.read_file(path.join(out, "demo", name));
  };
  return { format, asset, write };
}

it("6.99/8.0 离线重载、人工放行、NUL/格式原样写回、坏成员隔离与重复导出", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-format-"));
  for (const version of ["6.99.8", "8.0.3"] as const) {
    const sub = path.join(temp.path, version);
    const root = path.join(sub, "original");
    const native = create_renpy_fixture(root);
    native.write_file_sync(
      path.join(root, "renpy/__init__.py"),
      `version_tuple = (${version.split(".").join(", ")}, 0)\n`,
    );
    if (version.startsWith("6."))
      fs.renameSync(path.join(root, "lib/py3-windows-x86_64"), path.join(root, "lib/windows-i686"));
    native.write_file_sync(path.join(root, "game/script_version.txt"), "(6, 13, 0)\n");
    const compat_bytes = code_fixture(
      'asset = prefix + " suffix"\na = Text("Hello %s %%" % name)\nb = f"Hi {name}"',
    );
    native.write_file_sync(path.join(root, "game/compat.rpyc"), compat_bytes);

    const game = (await discover_renpy_source(root, native))!;
    const data = collect_renpy_files(game, native);
    const metadata = await import_metadata(game, data, native);
    expect(read_renpy_format_metadata(metadata).old_substitutions).toBe(false);

    const format = new GameFormat(new GameDirectoryOperations(), create_renpy_adapter(), native);
    const container = await format.create_container(
      data,
      "demo.renpy",
      [...data.keys()].join("\n"),
      undefined,
      metadata,
    );
    fs.renameSync(root, path.join(sub, "unavailable"));
    const parsed = await format.read_from_stream(container, "demo.renpy");
    expect(parsed.warnings).toEqual([]);

    const by_src = (src: string) => parsed.items.find((i) => i.src === src)!;
    const display = by_src("First line [lg_name].");
    const code = by_src("Program value");
    const items: Item[] = [
      { ...display, status: "PROCESSED", dst: "首句 [lg_name。{#context}\0" },
      { ...code, status: "PROCESSED", dst: "C\0D" },
      { ...by_src("Common question?"), status: "PROCESSED", dst: "公共问题？" },
      {
        ...display,
        src: " suffix",
        dst: " 后缀",
        name_src: null,
        name_dst: null,
        status: "PROCESSED",
        extra_field: {
          renpy: {
            internal_file_path: "game/compat.rpyc",
            digest: sha256(compat_bytes),
            key: JSON.stringify([
              JSON.stringify(["game/test.rpy", "1", "1"]),
              "code",
              17,
              " suffix",
            ]),
            usage: "code",
          },
        },
      },
      { ...by_src("Hello %s %%"), status: "PROCESSED", dst: "你好 %d" },
      { ...by_src('f"Hi {name}"'), status: "PROCESSED", dst: 'f"嗨 {nickname!r}"' },
    ];
    const out = path.join(sub, "out");
    const context = {
      paths: { translated_path: out, bilingual_path: out },
      source_files: [{ path: "demo.renpy", file_type: "RENPY" }],
      asset_reader: () => Buffer.from(container),
    };
    await format.write_to_path(items, context);

    const py2 = version.startsWith("6.");
    const first = native.read_file(path.join(out, "demo/game/script.rpyc"));
    const first_lang = native.read_text_file(path.join(out, "demo", RENPY_LANGUAGE_FILE));
    expect(await texts(first, py2)).toEqual(
      expect.arrayContaining(["首句 [lg_name。{#context}\0", "C\0D"]),
    );
    expect(await texts(native.read_file(path.join(out, "demo/game/compat.rpyc")), py2)).toEqual([
      " 后缀",
      "你好 %d",
      'f"嗨 {nickname!r}"',
    ]);
    expect(native.read_text_file(path.join(out, "demo", RENPY_STRINGS_FILE))).toContain(
      'old "Common question?"\n    new "公共问题？"',
    );

    await format.write_to_path(items, context);
    expect(native.read_file(path.join(out, "demo/game/script.rpyc")).equals(first)).toBe(true);
    expect(native.read_text_file(path.join(out, "demo", RENPY_LANGUAGE_FILE))).not.toBe(first_lang);
    await format.write_to_path([], context);
    expect(
      native.read_file(path.join(out, "demo/game/script.rpyc")).equals(compiled_fixture()),
    ).toBe(true);
    expect(native.read_text_file(path.join(out, "demo", RENPY_STRINGS_FILE))).not.toContain(
      "translate",
    );
    expect(native.exists(path.join(out, "demo", GAME_METADATA_MEMBER))).toBe(false);

    if (version === "8.0.3") {
      const broken = Buffer.from("not a compiled script");
      const broken_asset = await format.create_container(
        new Map([...data, ["game/unrelated.rpyc", broken]]),
        "demo.renpy",
        "",
        undefined,
        metadata,
      );
      const broken_ctx = { ...context, asset_reader: () => Buffer.from(broken_asset) };
      await format.write_to_path([{ ...code, status: "PROCESSED", dst: "独立代码" }], broken_ctx);
      expect(native.read_file(path.join(out, "demo/game/unrelated.rpyc")).equals(broken)).toBe(
        true,
      );
      await expect(
        format.write_to_path([{ ...display, status: "PROCESSED", dst: "正文" }], broken_ctx),
      ).rejects.toThrow("Cannot index Ren'Py member game/unrelated.rpyc");
      await format.write_to_path(
        [{ ...display, status: "PROCESSED", dst: display.src }],
        broken_ctx,
      );
      expect(
        native.read_file(path.join(out, "demo/game/script.rpyc")).equals(compiled_fixture()),
      ).toBe(true);
    }
  }
});

it("失效元数据在落盘前失败，配套输出提交失败后原子回滚整个资产", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-guard-"));
  const native = create_renpy_fixture(temp.path);
  const { format, items, context } = await import_fixture(temp.path, native);
  const item = items.find((e) => e.src.startsWith("First line"))!;
  const loc = read_renpy_metadata(item.extra_field);
  for (const [field, expected] of [
    ["digest", "digest changed"],
    ["internal_file_path", "file.invalid_structure"],
    ["key", "candidate changed"],
    ["src", "candidate changed"],
  ] as const) {
    const invalid = {
      ...item,
      dst: "译文",
      status: "PROCESSED" as const,
      ...(field === "src"
        ? { src: "stale" }
        : {
            extra_field: {
              renpy: { ...loc, [field]: field === "digest" ? "b".repeat(64) : "stale" },
            },
          }),
    };
    const rej = expect(format.write_to_path([invalid], context)).rejects;
    if (field === "internal_file_path") await rej.toMatchObject({ code: expected });
    else await rej.toThrow(expected);
  }
  expect(native.exists(context.paths.translated_path)).toBe(false);

  const dir = path.join(context.paths.translated_path, "demo");
  const old = new Map([
    ["game/script.rpyc", Buffer.from("old script")],
    [RENPY_LANGUAGE_FILE, Buffer.from("old language")],
    ["notes.txt", Buffer.from("unrelated")],
  ]);
  for (const [n, b] of old) native.write_file_sync(path.join(dir, n), b);
  const rename = native.rename.bind(native);
  vi.spyOn(native, "rename").mockImplementation((from, to) => {
    if (
      from.includes(path.sep + "stage" + path.sep) &&
      to.endsWith(path.normalize(RENPY_STRINGS_FILE))
    )
      throw new Error("injected commit failure");
    rename(from, to);
  });
  await expect(
    format.write_to_path([{ ...item, status: "PROCESSED", dst: "译文 [lg_name]。" }], context),
  ).rejects.toThrow("injected");
  for (const [n, b] of old) expect(native.read_file(path.join(dir, n))).toEqual(b);
  expect(native.exists(path.join(dir, RENPY_STRINGS_FILE))).toBe(false);
  expect(native.exists(path.join(dir, ".tmp"))).toBe(false);
});

it("跨成员字符串表重映射、冲突拒绝、旧用途找回及百分号与历史菜单语义", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-strings-"));
  const native = create_renpy_fixture(temp.path);
  native.write_file_sync(
    path.join(temp.path, "game/paragraph.rpyc"),
    code_fixture("message = _p('A  B')"),
  );
  native.write_file_sync(
    path.join(temp.path, "game/strings.rpymc"),
    strings_fixture([
      { language: null, old: "Common question?", text: "Existing base text" },
      { language: "french", old: "First line [lg_name].", text: "French text" },
      { language: "french", old: "Occupied", text: "Different text" },
      { language: "french", old: "A  B", text: "French paragraph" },
    ]),
  );
  const { format, items, context } = await import_fixture(temp.path, native);
  expect(items.some((i) => i.src === "Common question?")).toBe(false);
  const base = items.find((i) => i.src === "Existing base text")!;
  const display = items.find((i) => i.src === "First line [lg_name].")!;
  const paragraph = items.find((i) => i.src === "A  B")!;
  await format.write_to_path(
    [
      { ...base, status: "PROCESSED", dst: "基础译文" },
      {
        ...display,
        status: "PROCESSED",
        dst: "Translated [lg_name].",
        extra_field: { renpy: { ...read_renpy_metadata(display.extra_field), usage: "code" } },
      },
      { ...paragraph, status: "PROCESSED", dst: "C  D" },
    ],
    context,
  );
  const out = context.paths.translated_path;
  expect(
    (await extract_fixture(native.read_file(path.join(out, "demo/game/strings.rpymc")))).strings,
  ).toContainEqual(
    expect.objectContaining({ language: null, old: "Common question?", text: "基础译文" }),
  );
  const gen = native.read_text_file(path.join(out, "demo", RENPY_STRINGS_FILE));
  expect(gen).toContain("translate french strings:");
  expect(gen).toContain('old "Translated [lg_name]."\n    new "French text"');
  expect(gen).toContain('old "C  D"\n    new "French paragraph"');
  await expect(
    format.write_to_path([{ ...display, status: "PROCESSED", dst: "Occupied" }], context),
  ).rejects.toThrow("Conflicting generated");

  // 历史旧菜单 + 百分号语义 (true / null / false)。
  const menu = compiled_nodes([menu_node("Progress 100%%")]);
  const legacy = await metadata_asset(
    new Map([
      ["game/menu.rpyc", menu],
      [
        "game/strings.rpyc",
        strings_fixture([
          { language: null, old: "Progress 100%", text: "Base progress" },
          { language: "french", old: "Progress 100%", text: "Progrès 100%" },
        ]),
      ],
    ]),
    { old_substitutions: null, common: ["Common question?"] },
  );
  const lr = await legacy.format.read_from_stream(legacy.asset, "demo.renpy");
  expect(lr.items.some((i) => i.src === "Progress 100%%")).toBe(false);
  const lb = lr.items.find((i) => i.src === "Base progress")!;
  const lc = lr.items.find((i) => i.src === "Common question?")!;
  const cand = (await extract_fixture(menu)).candidates[0]!;
  const l_out = await legacy.write(path.join(temp.path, "legacy-out"), [
    {
      ...lb,
      src: cand.text,
      status: "PROCESSED",
      dst: "进度 100%",
      extra_field: {
        renpy: {
          internal_file_path: "game/menu.rpyc",
          digest: sha256(menu),
          usage: "menu",
          key: cand.key,
        },
      },
    },
    { ...lb, status: "PROCESSED", dst: "基础进度" },
    {
      ...lc,
      status: "PROCESSED",
      dst: "公共问题？",
      extra_field: { renpy: { ...read_renpy_metadata(lc.extra_field), digest: sha256(menu) } },
    },
  ]);
  expect((await texts(l_out("game/menu.rpyc")))[0]).toBe("进度 100%%");
  const ls = Buffer.from(l_out(RENPY_STRINGS_FILE)).toString();
  expect(ls).toContain(
    `translate french strings:\n    old ${quote_renpy_string("进度 100%")}\n    new ${quote_renpy_string("Progrès 100%")}`,
  );
  expect(ls).toContain(
    `translate None strings:\n    old ${quote_renpy_string("Common question?")}\n    new ${quote_renpy_string("公共问题？")}`,
  );

  const pct_script = compiled_nodes([
    object(
      "Say",
      dictionary({
        name: tuple(pickle_string("game/say.rpy"), opcode(0x4b, 1), opcode(0x4b, 1)),
        what: pickle_string("Rate"),
      }),
    ),
    menu_node("Choice"),
  ]);
  for (const [old_sub, expected] of [
    [true, "100%% %% %(name)s %%d"],
    [null, "100%% %% %(name)s %%d"],
    [false, "100% %% %(name)s %d"],
  ] as const) {
    const {
      format: f,
      asset,
      write,
    } = await metadata_asset(new Map([["game/script.rpyc", pct_script]]), {
      old_substitutions: old_sub,
    });
    const parsed_items = (await f.read_from_stream(asset, "demo.renpy")).items;
    const w = await write(
      path.join(temp.path, `pct-${String(old_sub)}`),
      parsed_items.map((i) => ({ ...i, status: "PROCESSED", dst: "100% %% %(name)s %d" })),
    );
    expect(await texts(w("game/script.rpyc"))).toEqual([expected, expected]);
  }
});

it("说话者仅提取当前语句明确姓名，支持旧独立姓名及共享消费边约束", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-speaker-"));
  for (const [idx, [who, expected]] of (
    [
      ["'Alice'", "Alice"],
      ["('Al' 'ice')", "Alice"],
      ["Character('Alice', color='#fff')", "Alice"],
      ["Character('expr', dynamic=True)", null],
      ["protagonist", null],
    ] as const
  ).entries()) {
    const dir = path.join(temp.path, `who-${idx}`);
    const native = create_renpy_fixture(dir);
    native.write_file_sync(
      path.join(dir, "game/characters.rpyc"),
      code_fixture("protagonist = Character('Defined Alice')"),
    );
    native.write_file_sync(
      path.join(dir, "game/dialogue.rpyc"),
      compiled_slots([[speaker_say(who, 1)], [speaker_say(who, 1)]]),
    );
    const { items, format, context } = await import_fixture(dir, native);
    const dialogue = items.find((i) => i.src === "Line 1")!;
    expect(dialogue.name_src).toBe(expected);
    if (!expected) continue;
    expect(items.some((i) => i.src === expected)).toBe(false);
    await format.write_to_path(
      [{ ...dialogue, dst: dialogue.src, name_dst: "爱丽丝", status: "PROCESSED" }],
      context,
    );
    const out = await extract_fixture(
      native.read_file(path.join(context.paths.translated_path, "demo/game/dialogue.rpyc")),
    );
    expect(out.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: "爱丽丝",
          coordinates: [expect.objectContaining({ slot: 1 }), expect.objectContaining({ slot: 2 })],
        }),
        expect.objectContaining({ text: "Line 1" }),
      ]),
    );
    if (who.includes("color")) expect(out.candidates.some((c) => c.text === "#fff")).toBe(true);
    await expect(
      format.write_to_path(
        [
          {
            ...dialogue,
            dst: dialogue.src,
            name_src: "stale",
            name_dst: "错",
            status: "PROCESSED",
          },
        ],
        context,
      ),
    ).rejects.toThrow("speaker original changed");
  }

  for (const shared of [false, true]) {
    const dir = path.join(temp.path, `shared-${shared}`);
    const native = create_renpy_fixture(dir);
    const chars = code_fixture(
      "protagonist = Character('Alice')\ndynamic = Character('expression', dynamic=True)",
    );
    native.write_file_sync(path.join(dir, "game/characters.rpyc"), chars);
    const expr = Buffer.concat([
      Buffer.from("crenpy.astsupport\nPyExpr\n"),
      tuple(pickle_string("'Alice'")),
      opcode(0x52, 0x71, 0),
    ]);
    native.write_file_sync(
      path.join(dir, "game/dialogue.rpyc"),
      compiled_nodes([
        speaker_say(shared ? expr : "'Alice'", 1),
        speaker_say(shared ? opcode(0x68, 0) : "'Alice'", 2),
      ]),
    );
    const { items, format, context } = await import_fixture(dir, native);
    const lines = items.filter((i) => i.src === "Line 1" || i.src === "Line 2");
    expect(lines.map((i) => i.name_src)).toEqual(shared ? [null, null] : ["Alice", "Alice"]);
    if (!shared) {
      const legacy = (await extract_fixture(chars)).candidates.map((c, idx) => ({
        ...lines[0]!,
        row: 100 + idx,
        src: c.text,
        dst: idx === 0 ? "旧姓名" : "legacy_expression",
        name_src: null,
        name_dst: null,
        status: "PROCESSED" as const,
        extra_field: {
          renpy: {
            internal_file_path: "game/characters.rpyc",
            digest: sha256(chars),
            key: c.key,
            usage: "display",
          },
        },
      }));
      await format.write_to_path(
        [
          ...legacy,
          ...lines.map((i, idx) => ({
            ...i,
            dst: i.src,
            name_dst: idx ? "乙" : "甲",
            status: "PROCESSED" as const,
          })),
        ],
        context,
      );
      expect(
        await texts(
          native.read_file(path.join(context.paths.translated_path, "demo/game/characters.rpyc")),
        ),
      ).toEqual(["旧姓名", "legacy_expression"]);
      expect(
        await texts(
          native.read_file(path.join(context.paths.translated_path, "demo/game/dialogue.rpyc")),
        ),
      ).toEqual(expect.arrayContaining(["甲", "乙", "Line 1", "Line 2"]));
    }
  }
});
