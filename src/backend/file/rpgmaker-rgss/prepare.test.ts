import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { rgss_archive_fixture } from "../../../test/rgss-archive-fixture";
import { FileFormatService } from "../file-format-service";
import { prepare_game_source } from "../shared/game/engines";
import { read_game_container } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import {
  discover_rgss_source,
  RGSS_ARCHIVES,
  RGSS_VERSIONS,
  type RGSSSource,
  type RGSSVersion,
} from "./source";

const prepare_source = (game: RGSSSource, native: NativeFs) =>
  prepare_game_source({ kind: "game", file_type: "RPGMAKER_RGSS", game }, native);

function game(root: string, version: RGSSVersion, unpacked = false) {
  const ext = RGSS_VERSIONS[version];
  fs.mkdirSync(path.join(root, "Data"), { recursive: true });
  fs.mkdirSync(path.join(root, "Custom"), { recursive: true });
  fs.writeFileSync(path.join(root, "Game.ini"), "[Game]\nScripts=Custom/Main" + ext);
  fs.writeFileSync(path.join(root, "Custom/Main" + ext), "old script");
  fs.writeFileSync(path.join(root, "Data/Actors" + ext), "old actors");
  if (unpacked) fs.writeFileSync(path.join(root, "Data/System" + ext), "existing system");
  const files = new Map([
    ["Data/System" + ext, Buffer.from("system")],
    ["Data/Actors" + ext, Buffer.from("actors")],
    ["Custom/Main" + ext, Buffer.from("scripts")],
    ["Graphics/picture.png", Buffer.from("picture")],
  ]);
  const archive = path.join(root, "Game" + RGSS_ARCHIVES[version]);
  fs.writeFileSync(archive, rgss_archive_fixture(version === "ace" ? 3 : 1, files));
  return { archive, files };
}

it("三代归档完整解包、覆盖散装、保留独立文件/备份且支持无 System 归档与重复准备", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-prepare-"));
  const native = new NativeFs();

  for (const version of ["xp", "vx", "ace"] as const) {
    const dir = path.join(temp.path, version);
    const { archive, files } = game(dir, version, version === "ace");
    fs.mkdirSync(path.join(dir, "Graphics"));
    fs.writeFileSync(path.join(dir, "Graphics/picture.png"), "old picture");
    fs.writeFileSync(path.join(dir, "Data/extra.txt"), "extra");
    const service = new FileFormatService(new GameDirectoryOperations(), { target_language: "ZH" });
    const prepared = await service.prepare_source(
      (await service.collect_source_file_entries([dir]))[0]!,
    );
    const { members } = read_game_container(prepared.content, "game.zip");
    for (const [name, member] of members)
      expect(fs.readFileSync(path.join(dir, name)).equals(member.contentSync())).toBe(true);
    expect(fs.existsSync(archive)).toBe(false);
    expect(fs.readFileSync(path.join(dir, "Data/extra.txt"), "utf8")).toBe("extra");
    for (const [name, bytes] of files)
      expect(fs.readFileSync(path.join(dir, name)).equals(bytes)).toBe(true);
    const before = fs.readdirSync(dir);
    await prepare_source(discover_rgss_source(dir, native)!, native);
    expect(fs.readdirSync(dir)).toEqual(before);
  }

  // 归档不含 System 也正常合并。
  const no_sys = path.join(temp.path, "no-system");
  const { archive } = game(no_sys, "ace");
  fs.writeFileSync(
    archive,
    rgss_archive_fixture(3, new Map([["Data/Actors.rvdata2", Buffer.from("new actors")]])),
  );
  await prepare_source(discover_rgss_source(no_sys, native)!, native);
  expect(fs.existsSync(archive)).toBe(false);
  expect(fs.readFileSync(path.join(no_sys, "Data/Actors.rvdata2"), "utf8")).toBe("new actors");
});

it("提取失败、目录链接穿越与引擎/协议/目录冲突在改写前全部拒绝并保留原状", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-reject-"));

  // 1) 提取失败恢复。
  const extract_dir = path.join(temp.path, "extract");
  const { archive: a1 } = game(extract_dir, "ace");
  const native = new NativeFs();
  const open = native.open_file.bind(native);
  vi.spyOn(native, "open_file").mockImplementation(async (file, flags) => {
    if (flags === "wx") throw new Error("extract failure");
    return open(file, flags);
  });
  await expect(prepare_source(discover_rgss_source(extract_dir, native)!, native)).rejects.toThrow(
    "extract failure",
  );
  expect(fs.existsSync(a1)).toBe(true);
  expect(fs.existsSync(path.join(extract_dir, ".tmp"))).toBe(false);

  // 2) 目录链接拒绝。
  const link_dir = path.join(temp.path, "link");
  const outside = path.join(temp.path, "outside");
  const { archive: a2 } = game(link_dir, "ace");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "picture.png"), "outside");
  new NativeFs().create_directory_link(outside, path.join(link_dir, "Graphics"));
  await expect(
    prepare_source(discover_rgss_source(link_dir, new NativeFs())!, new NativeFs()),
  ).rejects.toThrow("Unsafe game filesystem path");
  expect(fs.existsSync(a2)).toBe(true);
  expect(fs.readFileSync(path.join(outside, "picture.png"), "utf8")).toBe("outside");

  // 3) 引擎/协议/目录冲突。
  for (const kind of ["engine", "protocol", "directory-system"] as const) {
    const dir = path.join(temp.path, kind);
    const { archive } = game(dir, "ace");
    if (kind === "engine") fs.appendFileSync(path.join(dir, "Game.ini"), "\nLibrary=RGSS202J.dll");
    if (kind === "protocol")
      fs.writeFileSync(
        archive,
        rgss_archive_fixture(1, new Map([["Data/System.rvdata2", Buffer.from("x")]])),
      );
    if (kind === "directory-system") fs.mkdirSync(path.join(dir, "Data/System.rvdata2"));
    await expect(
      (async () => prepare_source(discover_rgss_source(dir, new NativeFs())!, new NativeFs()))(),
    ).rejects.toThrow();
    expect(fs.existsSync(archive)).toBe(true);
  }
});
