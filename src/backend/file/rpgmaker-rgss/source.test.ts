import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { rgss_archive_fixture } from "../../../test/rgss-archive-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { read_game_container } from "../shared/game/format";
import { discover_rgss_source, read_rgss_game, script_path } from "./source";

it("目录/EXE 发现归档并拒绝配置与归档直接入口，容器按当前系统判定代际", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-input-"));
  const native = new NativeFs();
  const ini = path.join(temp.path, "Game.ini");
  const archive = path.join(temp.path, "Game.rgss3a");
  const exe = path.join(temp.path, "Game.EXE");
  fs.writeFileSync(ini, "[Game]\nScripts=Data/Scripts.rvdata2");
  fs.writeFileSync(archive, rgss_archive_fixture(3, new Map()));
  fs.writeFileSync(exe, "");

  const game = discover_rgss_source(temp.path, native);
  expect(game).toEqual({ root: temp.path, version: "ace", archive: "Game.rgss3a" });
  expect(discover_rgss_source(exe, native)).toEqual(game);
  expect(discover_rgss_source(ini, native)).toBeNull();
  expect(discover_rgss_source(archive, native)).toBeNull();

  const { members } = read_game_container(
    write_zip(
      new Map([
        ["Game.ini", "[Game]"],
        ["Data/System.rvdata2", ""],
        ["Data/Actors.rxdata", ""],
      ]),
    ),
    "game.zip",
  );
  await expect(read_rgss_game(members)).resolves.toMatchObject({ version: "ace" });
});

it("发现失败保留具体原因并拒绝非法 Scripts 路径与版本冲突", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-discovery-"));
  for (const [failure, pattern] of [
    ["read", /configuration access denied/u],
    ["decode", /cp932/u],
    ["header", /header/u],
    ["missing", /ENOENT/u],
  ] as const) {
    const root = path.join(temp.path, failure);
    fs.mkdirSync(root);
    const ini = path.join(root, "Game.ini");
    if (failure !== "missing") {
      fs.writeFileSync(
        ini,
        failure === "decode"
          ? Buffer.from([0x81])
          : Buffer.from("[Game]\nScripts=Data/Scripts.rvdata2"),
      );
    }
    fs.writeFileSync(
      path.join(root, "Game.rgss3a"),
      failure === "header" ? Buffer.from("broken") : rgss_archive_fixture(3, new Map()),
    );
    const native = new NativeFs();
    if (failure === "read") {
      const read = native.read_file.bind(native);
      vi.spyOn(native, "read_file").mockImplementation((file) => {
        if (file === ini) throw new Error("configuration access denied");
        return read(file);
      });
    }
    expect(() => discover_rgss_source(root, native)).toThrow(pattern);
  }

  for (const bad of [
    "../Scripts.rvdata2",
    "C:\\Scripts.rvdata2",
    ".TMP/Scripts.rvdata2",
    "Data/Scripts.rxdata",
  ]) {
    expect(() => script_path(Buffer.from("[Game]\nScripts=" + bad), "ace")).toThrow();
  }
});
