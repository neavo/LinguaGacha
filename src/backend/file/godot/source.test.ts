import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import {
  build_resource,
  godot_executable_fixture,
  godot_pack_fixture,
  godot_project_fixture,
} from "../../../test/godot-fixture";
import { complete_game_preparation } from "../shared/game/preparation";
import { discover_sources } from "../source-discovery";
import {
  apply_godot_pack_order,
  collect_godot_files,
  collect_godot_fonts,
  create_empty_pack,
  discover_godot_source,
  read_godot_pack_orders,
} from "./source";

it("发现目录/EXE、已展开目录、.exe 目录名及多坏包失败归集，拒绝直接包入口", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-source-"));
  const native = new NativeFs();

  const pck_dir = path.join(temp.path, "pck");
  const exe = path.join(pck_dir, "game.exe");
  const pck = path.join(pck_dir, "game.exe.pck");
  native.write_file_sync(exe, godot_executable_fixture());
  native.write_file_sync(
    pck,
    godot_pack_fixture(new Map([["project.binary", godot_project_fixture()]])),
  );
  const game = await discover_godot_source(pck_dir, native);
  expect(game).toMatchObject({ executable: exe, external: [{ file: pck }] });
  expect(await discover_godot_source(exe, native)).toEqual(game);
  expect(await discover_godot_source(pck, native)).toBeNull();

  // 已展开目录无需 EXE，显式选程序保留该程序路径。
  const loose_dir = path.join(temp.path, "loose");
  native.write_file_sync(path.join(loose_dir, "project.binary"), godot_project_fixture());
  fs.mkdirSync(path.join(loose_dir, ".godot"));
  expect(await discover_godot_source(loose_dir, native)).toMatchObject({
    root: loose_dir,
    embedded: null,
    external: [],
  });
  const selected_exe = path.join(loose_dir, "selected.EXE");
  native.write_file_sync(selected_exe, "");
  expect(await discover_godot_source(selected_exe, native)).toMatchObject({
    executable: selected_exe,
  });

  // 目录名带 .exe 保留目录输入身份；多坏包归集 failure 且保留兄弟文件。
  const exe_folder = path.join(temp.path, "folder.exe");
  native.write_file_sync(
    path.join(exe_folder, "game.pck"),
    godot_pack_fixture(new Map([["project.binary", godot_project_fixture()]])),
  );
  expect((await discover_sources([exe_folder], native))[0]!.source_path).toBe(exe_folder);

  const bad_parent = path.join(temp.path, "bad-parent");
  native.write_file_sync(path.join(bad_parent, "game/a.pck"), "bad");
  native.write_file_sync(path.join(bad_parent, "game/b.pck"), "bad");
  native.write_file_sync(path.join(bad_parent, "text.txt"), "Hello");
  expect((await discover_sources([bad_parent], native)).map((e) => e.source.kind)).toEqual([
    "failure",
    "file",
  ]);
});

it("候选收集筛选文本/脚本/场景/坏候选、应用暂存覆盖并独立收集字体映射", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-collect-"));
  const native = new NativeFs();
  const font_import = Buffer.from('[remap]\ntype="FontFile"\npath="res://font.fontdata"\n');
  for (const [name, bytes] of new Map<string, string | Buffer>([
    ["project.binary", "old"],
    ["main.gd", 'var text = "Hello world"'],
    ["scene.scn", build_resource("PackedScene", new Map())],
    ["data.res", build_resource("Resource", new Map())],
    ["font.res", build_resource("FontFile", new Map())],
    ["image.res", build_resource("CompressedTexture2D", new Map())],
    ["bad.res", "broken"],
    ["Table.RES", build_resource("Translation", new Map())],
    ["texture.import", '[remap]\ntype="Texture2D"'],
    ["backup_lg/old.gd", "backup"],
    ["backup_lg/old.import", font_import],
    [".tmp/old.gd", "stage"],
  ])) {
    native.write_file_sync(path.join(temp.path, name), bytes);
  }
  const staging = path.join(temp.path, ".tmp/staging");
  native.write_file_sync(path.join(staging, "project.binary"), godot_project_fixture());
  native.write_file_sync(path.join(staging, "fonts/test.ttf.import"), font_import);

  const game = {
    root: temp.path,
    executable: "game.exe",
    embedded: null,
    external: [],
    settings_file: null,
  } as const;
  const prepared = complete_game_preparation(staging, {
    writes: ["project.binary", "fonts/test.ttf.import"],
  }).sources;
  const data = collect_godot_files(game, native, undefined, prepared);
  expect([...data.keys()].sort()).toEqual([
    "Table.RES",
    "bad.res",
    "data.res",
    "main.gd",
    "project.binary",
    "scene.scn",
  ]);
  expect(Buffer.from(data.get("project.binary")!).equals(godot_project_fixture())).toBe(true);
  expect([...collect_godot_fonts(game, native, undefined, prepared).fonts]).toEqual([
    ["fonts/test.ttf.import", font_import],
  ]);
});

it("外部包按自然顺序预览，排序应用与反序列化校验完整覆盖集合", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-order-"));
  const native = new NativeFs();
  for (const name of ["patch10.pck", "patch2.pck", "game.pck"]) {
    native.write_file_sync(path.join(temp.path, name), godot_pack_fixture(new Map()));
  }
  native.write_file_sync(path.join(temp.path, "empty.pck"), create_empty_pack());
  const game = (await discover_godot_source(temp.path, native))!;
  expect(game.external.map((c) => path.basename(c.file))).toEqual([
    "game.pck",
    "patch2.pck",
    "patch10.pck",
  ]);

  const ordered = ["patch10.pck", "patch2.pck", "game.pck"];
  expect(
    apply_godot_pack_order(game, { game_root: temp.path, ordered_pcks: ordered }).external.map(
      (c) => path.basename(c.file),
    ),
  ).toEqual(ordered);
  for (const bad of [
    ["game.pck"],
    ["game.pck", "game.pck", "patch2.pck"],
    ["../game.pck", "patch2.pck", "patch10.pck"],
  ]) {
    expect(() =>
      apply_godot_pack_order(game, { game_root: temp.path, ordered_pcks: bad }),
    ).toThrow();
  }
  for (const bad of [
    {},
    [{ game_root: temp.path, ordered_pcks: [1] }],
    [
      { game_root: temp.path, ordered_pcks: [] },
      { game_root: temp.path, ordered_pcks: [] },
    ],
  ]) {
    expect(() => read_godot_pack_orders(bad)).toThrow();
  }
});
