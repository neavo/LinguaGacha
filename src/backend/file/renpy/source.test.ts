import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { code_fixture, compiled_fixture, create_renpy_fixture } from "../../../test/renpy-fixture";
import { complete_game_preparation } from "../shared/game/preparation";
import { read_compiled, write_compiled } from "./compiled";
import { RENPY_GENERATED_MARKER, RENPY_LANGUAGE_FILE } from "./generated";
import { read_renpy_format_metadata } from "./profile";
import {
  collect_renpy_files,
  collect_renpy_fonts,
  discover_renpy_source,
  prepare_renpy_import,
} from "./source";

type Script = readonly [
  file: string,
  source: string,
  context?: "init" | "early" | "runtime" | "conditional",
  priority?: number,
];

async function substitutions(
  scripts: readonly Script[],
  {
    version,
    markers = [],
    complete = true,
    grouped = false,
    extra = new Map<string, Uint8Array>(),
  }: {
    version?: string;
    markers?: readonly string[];
    complete?: boolean;
    grouped?: boolean;
    extra?: ReadonlyMap<string, Uint8Array>;
  } = {},
): Promise<boolean> {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-semantics-"));
  const native = create_renpy_fixture(temp.path);
  if (grouped) {
    const script = path.join(temp.path, "renpy/script.py");
    native.write_file_sync(
      script,
      native.read_text_file(script) + "\nself.script_files.sort(key=game_key)\n",
    );
  }
  const game = (await discover_renpy_source(temp.path, native))!;
  const data = new Map<string, Uint8Array>(
    scripts.map(([file, source, context, priority]) => [
      file,
      code_fixture(source, context ?? "init", priority ?? 0),
    ]),
  );
  for (const [name, bytes] of extra) data.set(name, bytes);
  if (version !== undefined) data.set("game/script_version.txt", Buffer.from(version));
  const imported = await prepare_renpy_import(
    game,
    { data, files: [...data.keys(), ...markers], complete },
    native,
  );
  return read_renpy_format_metadata(imported.metadata).old_substitutions;
}

it("游戏入口共用身份，收集原稿与字体排除缓存/存档/已生成文件并拒绝外来保留名", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-discover-"));
  const native = create_renpy_fixture(temp.path);
  const game = (await discover_renpy_source(temp.path, native))!;
  expect(await discover_renpy_source(path.join(temp.path, "Game.exe"), native)).toEqual(game);
  expect(await discover_renpy_source(path.join(temp.path, "game"), native)).toEqual(game);

  const before = collect_renpy_files(game, native);
  const generated = path.join(temp.path, RENPY_LANGUAGE_FILE);
  native.write_file_sync(generated, RENPY_GENERATED_MARKER + "\n");
  native.write_file_sync(generated + "c", compiled_fixture());
  native.write_file_sync(path.join(temp.path, "game/cache/unused.rpyc"), "not compiled");
  expect(collect_renpy_files(game, native)).toEqual(before);

  native.write_file_sync(generated, "unrelated source");
  expect(() => collect_renpy_files(game, native)).toThrow("Reserved Ren'Py file conflict");
  fs.unlinkSync(generated);
  fs.unlinkSync(generated + "c");

  for (const name of [
    "game/main.ttf",
    "game/cache/cache.ttf",
    "game/saves/save.otf",
    "backup_lg/game/old.ttf",
  ]) {
    native.write_file_sync(path.join(temp.path, name), "loose");
  }
  const staging = path.join(temp.path, ".tmp/stage");
  native.write_file_sync(path.join(staging, "game/main.ttf"), "prepared Type 1");
  native.write_file_sync(path.join(staging, "game/extra.OTF"), "prepared OTF");
  const fonts = collect_renpy_fonts(
    game,
    native,
    undefined,
    complete_game_preparation(staging, { writes: ["game/main.ttf", "game/extra.OTF"] }).sources,
  );
  expect([...fonts.fonts.keys()]).toEqual(["game/extra.OTF", "game/main.ttf"]);
  expect(Buffer.from(fonts.fonts.get("game/main.ttf")!).toString()).toBe("prepared Type 1");
  expect(fonts.data.size).toBe(0);
});

it("百分号替换语义按初始化优先级、兼容版本区间、分组标记与残缺/冲突回退综合裁决", async () => {
  // 游戏脚本直接赋值、非确定/局部/运行时忽略、优先级与 early 顺序。
  expect(await substitutions([["game/a.rpyc", "renpy.config.old_substitutions = False"]])).toBe(
    false,
  );
  expect(
    await substitutions([
      ["game/a.rpyc", "config.old_substitutions = choose()"],
      ["game/b.rpyc", "config.old_substitutions = False", "conditional"],
      ["game/c.rpyc", "config.old_substitutions = False", "runtime"],
      [
        "game/d.rpyc",
        "def f(self):\n    config = self.cfg()\n    config.old_substitutions = False",
      ],
    ]),
  ).toBe(true);
  expect(
    await substitutions([
      ["game/a.rpyc", "config.old_substitutions = False", "init", 10],
      ["game/z.rpyc", "config.old_substitutions = True", "init", 0],
    ]),
  ).toBe(false);
  expect(
    await substitutions([
      ["game/a.rpyc", "config.old_substitutions = True", "init", -999],
      ["game/z.rpyc", "config.old_substitutions = False", "early"],
    ]),
  ).toBe(true);

  // script_version.txt 区间 [6.13.0, 6.13.8] 与游戏声明优先级覆盖。
  for (const [version, expected] of [
    ["(6, 12, 2)", true],
    ["(6, 13, 0)", false],
    ["(6, 13, 8)", false],
    ["(6, 13, 9)", true],
    ["6.13.0", true],
  ] as const) {
    expect(await substitutions([], { version })).toBe(expected);
  }
  expect(
    await substitutions([["game/a.rpyc", "config.old_substitutions = True"]], {
      version: "(6, 13, 0)",
    }),
  ).toBe(true);
  expect(
    await substitutions([["game/a.rpyc", "config.old_substitutions = True", "init", -1100]], {
      version: "(6, 13, 0)",
    }),
  ).toBe(false);
  expect(await substitutions([["game/a.rpyc", "config.script_version = (6, 13, 0)"]])).toBe(false);

  // 新引擎分组标记。
  const grouped_scripts: Script[] = [
    ["game/mods/x.rpyc", "config.old_substitutions = False"],
    ["game/z.rpyc", "config.old_substitutions = True"],
  ];
  expect(await substitutions(grouped_scripts, { grouped: true })).toBe(true);
  expect(
    await substitutions(grouped_scripts, { grouped: true, markers: ["game/mods/mods.txt"] }),
  ).toBe(false);

  // 不完整快照、坏脚本或槽位矛盾回退到默认/兼容设置。
  const declared: Script[] = [["game/a.rpyc", "config.old_substitutions = False"]];
  expect(await substitutions(declared, { complete: false })).toBe(true);
  expect(await substitutions(declared, { complete: false, version: "(6, 13, 0)" })).toBe(false);
  expect(
    await substitutions(declared, { extra: new Map([["game/broken.rpyc", Buffer.from("bad")]]) }),
  ).toBe(true);

  const slot = async (source: string) => (await read_compiled(code_fixture(source)))[0]!.data;
  const conflicting = write_compiled(compiled_fixture(), [
    { slot: 1, data: await slot("config.old_substitutions = False") },
    { slot: 2, data: await slot("config.old_substitutions = True") },
  ]);
  const consistent = write_compiled(compiled_fixture(), [
    { slot: 1, data: await slot("config.old_substitutions = False") },
    { slot: 2, data: await slot("config.old_substitutions = False") },
  ]);
  expect(await substitutions([], { extra: new Map([["game/a.rpyc", conflicting]]) })).toBe(true);
  expect(await substitutions([], { extra: new Map([["game/a.rpyc", consistent]]) })).toBe(false);
});
