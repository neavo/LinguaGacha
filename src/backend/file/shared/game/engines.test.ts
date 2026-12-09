import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../../native/native-fs";
import { GAME_ENGINES, type GameSource } from "./engines";
import { complete_game_preparation } from "./preparation";

it("MV/MZ 与 WOLF 收集遵循暂存覆盖与移除清单，跳过无关素材", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-engines-collect-"));
  const native = new NativeFs();

  for (const prefix of ["", "www"]) {
    const dir = path.join(temp.path, prefix || "mz");
    const local = (name: string) => [prefix, name].filter(Boolean).join("/");
    for (const name of [
      "data/System.json",
      "data/Removed.json",
      "js/plugins.js",
      "js/plugins/Menu.js",
      "img/a.png",
    ]) {
      native.write_file_sync(path.join(dir, local(name)), "old " + name);
    }
    const staging = path.join(dir, ".tmp/stage");
    native.write_file_sync(path.join(staging, local("data/System.json")), "prepared data");
    const data = await GAME_ENGINES.RPGMAKER_MV_MZ.collect(
      {
        kind: "game",
        file_type: "RPGMAKER_MV_MZ",
        game: { root: dir, data_root: path.join(dir, prefix), engine: "mz" },
      },
      native,
      undefined,
      complete_game_preparation(staging, {
        writes: [local("data/System.json")],
        removes: [local("data/Removed.json")],
      }).sources,
    );
    expect([...data.keys()]).toEqual(
      ["data/System.json", "js/plugins.js", "js/plugins/Menu.js"].map(local).sort(),
    );
    expect(Buffer.from(data.get(local("data/System.json"))!).toString()).toBe("prepared data");
  }

  const wolf_dir = path.join(temp.path, "wolf");
  for (const name of [
    "Data/BasicData/Game.dat",
    "Data/BasicData/Database.project",
    "Data/MapData/a.mps",
    "Data/Picture/a.png",
    "Fonts/nested/config.txt",
    "CUSTOM.TTF",
  ]) {
    native.write_file_sync(path.join(wolf_dir, name), name);
  }
  const skipped = new Set(
    ["Data/Picture/a.png", "Fonts/nested/config.txt", "CUSTOM.TTF"].map((n) =>
      path.join(wolf_dir, n),
    ),
  );
  const spies = (["stat", "lstat", "read_file"] as const).map((m) => vi.spyOn(native, m));
  const wolf_data = await GAME_ENGINES.WOLFRPG.collect(
    {
      kind: "game",
      file_type: "WOLFRPG",
      game: { root: wolf_dir, data_root: path.join(wolf_dir, "Data"), archives: [], key_files: [] },
    },
    native,
  );
  expect([...wolf_data.keys()]).toEqual([
    "Data/BasicData/Database.project",
    "Data/BasicData/Game.dat",
    "Data/MapData/a.mps",
  ]);
  for (const spy of spies) expect(spy.mock.calls.some(([f]) => skipped.has(f))).toBe(false);
});

it("RGSS 收集配置脚本并复用已枚举的数据目录，缺失目标明确失败", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-engines-rgss-"));
  for (const directory of ["Data", "Custom"]) {
    const dir = path.join(temp.path, directory);
    const native = new NativeFs();
    const script = directory + "/Main.rvdata2";
    native.write_file_sync(
      path.join(dir, "Game.ini"),
      "[Game]\nScripts=" + directory + "/main.rvdata2",
    );
    for (const name of [
      "Data/System.rvdata2",
      "Data/nested/Actor.rvdata2",
      script,
      "Graphics/a.png",
    ]) {
      native.write_file_sync(path.join(dir, name), name);
    }
    const source: GameSource = {
      kind: "game",
      file_type: "RPGMAKER_RGSS",
      game: { root: dir, version: "ace", archive: null },
    };
    const staging = path.join(dir, ".tmp/stage");
    native.write_file_sync(path.join(staging, script), "prepared script");
    const enumerate = vi.spyOn(native, "read_dirents");
    const read = vi.spyOn(native, "read_file");
    const data = await GAME_ENGINES.RPGMAKER_RGSS.collect(
      source,
      native,
      undefined,
      complete_game_preparation(staging, { writes: [script] }).sources,
    );
    expect([...data.keys()].sort()).toEqual(
      ["Game.ini", "Data/System.rvdata2", "Data/nested/Actor.rvdata2", script].sort(),
    );
    expect(Buffer.from(data.get(script)!).toString()).toBe("prepared script");
    expect(read.mock.calls.filter(([n]) => n === path.join(dir, "Game.ini"))).toHaveLength(1);
    expect(enumerate.mock.calls.filter(([n]) => n === path.join(dir, "Data"))).toHaveLength(1);
    fs.unlinkSync(path.join(dir, script));
    await expect(
      async () => await GAME_ENGINES.RPGMAKER_RGSS.collect(source, native),
    ).rejects.toThrow("Missing game source file");
  }
});
