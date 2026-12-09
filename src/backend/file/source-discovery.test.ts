import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../native/native-fs";
import { evb_fixture } from "../../test/evb-fixture";
import { godot_pack_fixture, godot_project_fixture } from "../../test/godot-fixture";
import { rgss_archive_fixture } from "../../test/rgss-archive-fixture";
import { wolf_files } from "../../test/wolf-fixture";
import { discover_source, discover_sources } from "./source-discovery";

it.each([
  ["GODOT", ".godot"],
  ["RPGMAKER_MV_MZ", ".rpgmaker"],
  ["RPGMAKER_RGSS", ".rpgmaker"],
  ["WOLFRPG", ".wolfrpg"],
] as const)("%s 来源按游戏根目录名生成 %s 资产并去重启动程序", async (file_type, extension) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-source-extension-"));
  const native = new NativeFs();
  const root = path.join(temp.path, "我的游戏.zip");
  if (file_type === "GODOT") {
    native.write_file_sync(
      path.join(root, "game.pck"),
      godot_pack_fixture(new Map([["project.binary", godot_project_fixture()]])),
    );
  } else if (file_type === "RPGMAKER_MV_MZ") {
    native.write_file_sync(path.join(root, "data/System.json"), "{}");
    native.write_file_sync(path.join(root, "js/rmmz_core.js"), "// engine");
  } else if (file_type === "RPGMAKER_RGSS") {
    native.write_file_sync(path.join(root, "Game.ini"), "[Game]\nScripts=Data/Scripts.rvdata2");
    native.write_file_sync(path.join(root, "Game.rgss3a"), rgss_archive_fixture(3, new Map()));
  } else {
    for (const [name, bytes] of wolf_files()) native.write_file_sync(path.join(root, name), bytes);
  }
  expect(await discover_source(root, native)).toMatchObject({
    file_path: "我的游戏.zip" + extension,
    file_type,
    source: { kind: "game", file_type },
  });
  if (file_type === "GODOT" || file_type === "RPGMAKER_RGSS") {
    const ignored = file_type === "GODOT" ? ["game.pck"] : ["Game.ini", "Game.rgss3a"];
    for (const name of ignored)
      expect(await discover_sources([path.join(root, name)], native)).toEqual([]);
  }
  const exe = path.join(root, "Game.EXE");
  native.write_file_sync(exe, "");
  expect(await discover_sources([root, exe], native)).toMatchObject([
    { file_type, source: { kind: "game", file_type } },
  ]);
});

it("EVB 入口冲突、目录失败不遮蔽散装入口及目录发现去重与空格保留", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-source-evb-"));
  const native = new NativeFs();
  const evb_dir = path.join(temp.path, "evb");
  const bytes = evb_fixture(
    new Map([
      ["data/System.json", Buffer.from("{}")],
      ["js/rmmz_core.js", Buffer.from("// fixture")],
    ]),
  );
  const first = path.join(evb_dir, "Selected.exe");
  const second = path.join(evb_dir, "Other.exe");
  for (const file of [first, second]) native.write_file_sync(file, bytes);
  await expect(discover_sources([evb_dir], native)).rejects.toThrow("Multiple EVB");
  await expect(discover_sources([first, second], native)).rejects.toThrow("Conflicting game");
  expect((await discover_sources([first], native))[0]!.source_path).toBe(first);

  const mixed_dir = path.join(temp.path, "mixed");
  native.write_file_sync(path.join(mixed_dir, "data/System.json"), "{}");
  native.write_file_sync(path.join(mixed_dir, "js/rmmz_core.js"), "// engine");
  native.write_file_sync(
    path.join(mixed_dir, "broken.exe"),
    evb_fixture(new Map()).subarray(0, -1),
  );
  const unpacked = path.join(mixed_dir, "unpacked.exe");
  native.write_file_sync(unpacked, "");
  expect((await discover_sources([mixed_dir, unpacked], native)).map((e) => e.source.kind)).toEqual(
    ["failure", "game"],
  );

  const left = path.join(temp.path, "left");
  const right = path.join(temp.path, "right");
  native.write_file_sync(path.join(left, "script.txt"), "左");
  native.write_file_sync(path.join(left, " script.txt"), "空格");
  native.write_file_sync(path.join(right, "script.JSON"), "右");
  native.write_file_sync(path.join(right, "ignored.bin"), "x");
  expect(
    (await discover_sources([left, left, "", "  ", right], native)).map((e) =>
      e.file_path.replace(/\\/gu, "/"),
    ),
  ).toEqual(["left/ script.txt", "left/script.txt", "right/script.JSON"]);
});

it("管理目录扫描排除、显式选择报错、读取失败归集且保留兄弟来源", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-source-managed-"));
  const native = new NativeFs();
  const normal = path.join(temp.path, "normal.txt");
  native.write_file_sync(normal, "normal");

  for (const name of ["backup_lg", ".tmp"] as const) {
    const dir = path.join(temp.path, name);
    const saved = path.join(dir, "nested/story.txt");
    native.write_file_sync(saved, "old");
    expect((await discover_sources([temp.path], native)).map((e) => e.source_path)).toEqual([
      normal,
    ]);
    const entries = await discover_sources([temp.path, dir, saved], native);
    expect(entries.find((e) => e.source_path === saved)!.source).toMatchObject({
      kind: "failure",
      error: new Error("Game management directory cannot be used as an import source: " + dir),
    });
    expect(entries.find((e) => e.source_path === normal)!.source.kind).toBe("file");
  }

  const backup = path.join(temp.path, "backup_lg");
  const saved = path.join(backup, "nested/story.txt");
  const failure = Object.assign(new Error("access denied"), { code: "EACCES" });
  const stat = native.stat.bind(native);
  vi.spyOn(native, "stat").mockImplementation((target) => {
    if (target === backup) throw failure;
    return stat(target);
  });
  const entries = await discover_sources([temp.path, saved], native);
  expect(entries.find((e) => e.source_path === normal)!.source.kind).toBe("file");
  expect(entries.find((e) => e.source_path === saved)!.source).toEqual({
    kind: "failure",
    error: failure,
  });
});
