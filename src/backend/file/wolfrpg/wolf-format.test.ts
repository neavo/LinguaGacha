import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { wolf_archive_fixture } from "../../../test/wolf-archive-fixture";
import { wolf_command, wolf_common, wolf_files } from "../../../test/wolf-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { FileFormatService } from "../file-format-service";
import { read_game_container } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { read_wolf_common } from "./common-events";
import { read_wolf_metadata } from "./item";
import { read_wolf_map } from "./map";
import { create_wolf_context } from "./wolf-format";

it("根目录/EXE/Data 去重解包并可离线重建与导出，未改文件原字节保留", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-format-"));
  const root = path.join(temp.path, "game");
  const native = new NativeFs();
  const files = wolf_files();
  native.write_file_sync(path.join(root, "GamePro.exe"), "fixture");
  native.write_file_sync(path.join(root, "Data/BasicData/CommonEvent.dat"), "old loose file");
  native.write_file_sync(
    path.join(root, "Data.wolf"),
    await wolf_archive_fixture(new Map([...files].map(([n, b]) => [n.slice(5), b])), 0),
  );
  const service = new FileFormatService(
    new GameDirectoryOperations(),
    { target_language: "ZH" },
    native,
  );
  const entries = await service.collect_source_file_entries([
    root,
    path.join(root, "GamePro.exe"),
    path.join(root, "Data"),
  ]);
  expect(entries).toHaveLength(1);
  expect(entries[0]!.file_type).toBe("WOLFRPG");

  const asset = await service.prepare_source(entries[0]!);
  expect(fs.existsSync(path.join(root, "Data.wolf"))).toBe(false);
  await expect(
    service.prepare_source((await service.collect_source_file_entries([root]))[0]!),
  ).resolves.toBeDefined();

  const parsed = await service.parse_asset("game.zip", asset.content, "WOLFRPG");
  expect(parsed.warnings).toEqual([]);
  const common = parsed.items.find(
    (i) => read_wolf_metadata(i.extra_field).location.kind === "common_command",
  )!;
  common.status = "PROCESSED";
  common.dst = "中文𠮷\n\\cdb[0:1:2]";
  const released = parsed.items.find((i) => {
    const m = read_wolf_metadata(i.extra_field);
    return m.internal_file_path.endsWith("Unregistered.mps") && m.location.kind === "map_command";
  })!;
  released.status = "PROCESSED";
  released.dst = "人工放行译文";

  fs.renameSync(root, root + "-moved");
  const out = path.join(temp.path, "output");
  await service.write_items(parsed.items.toReversed(), {
    paths: { translated_path: out, bilingual_path: path.join(temp.path, "bilingual") },
    asset_reader: async () => Buffer.from(asset.content),
    source_files: [{ path: "game.zip", file_type: "WOLFRPG" }],
  });
  for (const [name, bytes] of files) {
    const actual = fs.readFileSync(path.join(out, "game", name));
    if (name.endsWith("CommonEvent.dat"))
      expect(read_wolf_common(actual).slots.at(-1)!.text).toBe(common.dst);
    else if (name.endsWith("Unregistered.mps"))
      expect(read_wolf_map(actual).slots.some((s) => s.text === released.dst)).toBe(true);
    else expect(actual.equals(bytes)).toBe(true);
  }
});

it("公共事件引用决定数据库字段用途，损坏地图与缺失配对仅报告局部警告", async () => {
  for (const [strings, integers, usage] of [
    [["", "地图登记", "", "显示名称"], [9, 0, 9, 0x11100, 1600005], "metadata"],
    [[], [0, 0, 1, 0x11100, 1600005], "metadata"],
    [["", "地图登记", "", "显示名称"], [9, 0, 9, 0x10100, 1600005], "text"],
    [["", "地图登记", "", "显示名称"], [9, 0, 9, 0x11100, 1600006], "text"],
  ] as const) {
    const files = wolf_files();
    files.set(
      "Data/BasicData/CommonEvent.dat",
      wolf_common(0x91, [
        wolf_command(250, [...strings], [...integers]),
        wolf_command(122, ["BGM/\\cself[05].ogg"], [1600007, 0, 0]),
      ]),
    );
    const context = await create_wolf_context(
      read_game_container(write_zip(new Map<string, string | Uint8Array>(files)), "game.zip")
        .members,
    );
    const system = await context.read(
      "Data/BasicData/SysDatabase.dat",
      files.get("Data/BasicData/SysDatabase.dat")!,
    );
    expect(system!.slots.map((s) => [s.text, s.usage])).toEqual([
      ["MapData/Map001.mps", "metadata"],
      ["城镇", usage],
    ]);
  }

  const service = new FileFormatService(new GameDirectoryOperations(), { target_language: "ZH" });
  const files = wolf_files();
  files.set("Data/MapData/Broken.mps", Buffer.from([1]));
  files.delete("Data/BasicData/SysDatabase.project");
  const parsed = await service.parse_asset(
    "game.zip",
    write_zip(new Map<string, string | Uint8Array>(files)),
    "WOLFRPG",
  );
  expect(parsed.warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ internal_file_path: "Data/MapData/Broken.mps" }),
      expect.objectContaining({ code: "internal_file_parse_failed" }),
    ]),
  );
  expect(parsed.items.length).toBeGreaterThan(0);
});
