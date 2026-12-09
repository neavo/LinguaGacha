import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { wolf_archive_fixture } from "../../../test/wolf-archive-fixture";
import { wolf_files } from "../../../test/wolf-fixture";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { FileFormatService } from "../file-format-service";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { discover_wolf_source, wolf_source_root } from "./source";

it("替代扩展名按文件头区分密钥/归档/普通文件，支持 EXE 与名为 Data 的根目录", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-source-"));
  const native = new NativeFs();
  const root = path.join(temp.path, "Data");
  for (const [name, bytes] of wolf_files()) native.write_file_sync(path.join(root, name), bytes);
  native.write_file_sync(
    path.join(root, "Data/List.pak"),
    wolf_vector(wolf_vectors.keys[1]!.input),
  );
  native.write_file_sync(path.join(root, "Data/ordinary.bin"), "ordinary");
  native.write_file_sync(
    path.join(root, "Data/Picture.resource"),
    await wolf_archive_fixture(new Map()),
  );
  native.write_file_sync(path.join(root, "Game.EXE"), "launcher");

  const game = await discover_wolf_source(path.join(root, "Data"), native);
  expect(await discover_wolf_source(path.join(root, "Game.EXE"), native)).toEqual(game);
  expect(game?.key_files.map((k) => k.type)).toEqual(["A1"]);
  expect(game?.archives.map((a) => a.output_prefix)).toEqual(["Data/Picture"]);

  native.write_file_sync(path.join(root, "Data/List.pak"), await wolf_archive_fixture(new Map()));
  const updated = await discover_wolf_source(root, native);
  expect(updated?.key_files).toEqual([]);
  expect(updated?.archives.map((a) => a.output_prefix).sort()).toEqual([
    "Data/List",
    "Data/Picture",
  ]);

  const service = new FileFormatService(
    new GameDirectoryOperations(),
    { target_language: "ZH" },
    native,
  );
  expect(await service.collect_source_file_entries([root, path.join(root, "Data")])).toMatchObject([
    { file_type: "WOLFRPG" },
  ]);
  expect(
    await service.collect_source_file_entries([path.join(root, "Data/Picture.resource")]),
  ).toEqual([]);
});

it("散装 WolfX 核心可识别，坏归档边界阻止降级递归并按稳定顺序选择根/分包", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-boundary-"));
  const native = new NativeFs();

  const wolfx_dir = path.join(temp.path, "wolfx");
  native.write_file_sync(path.join(wolfx_dir, "Data/BasicData/Game.dat.wolfx"), "WOLFX");
  expect(wolf_source_root(wolfx_dir, native)).toBe(wolfx_dir);
  expect((await discover_wolf_source(wolfx_dir, native))?.archives).toEqual([]);
  native.write_file_sync(path.join(wolfx_dir, "Data/BasicData.assets"), "broken");
  await expect(discover_wolf_source(wolfx_dir, native)).rejects.toThrow("Unsupported WOLF archive");

  const parent = path.join(temp.path, "parent");
  const game_dir = path.join(parent, "game");
  native.write_file_sync(path.join(game_dir, "Data/BasicData.wolf"), Buffer.alloc(64));
  native.write_file_sync(path.join(game_dir, "notes.txt"), "must not leak");
  const service = new FileFormatService(
    new GameDirectoryOperations(),
    { target_language: "ZH" },
    native,
  );
  expect((await service.collect_source_file_entries([parent])).map((e) => e.source.kind)).toEqual([
    "failure",
  ]);

  native.write_file_sync(path.join(game_dir, "Data.wolf"), await wolf_archive_fixture(new Map()));
  expect((await service.collect_source_file_entries([game_dir]))[0]?.source.kind).toBe("failure");
  native.write_file_sync(
    path.join(game_dir, "Data/BasicData.wolf"),
    await wolf_archive_fixture(new Map()),
  );
  expect(
    (await discover_wolf_source(game_dir, native))?.archives.map((a) => a.output_prefix),
  ).toEqual(["Data", "Data/BasicData"]);
});
