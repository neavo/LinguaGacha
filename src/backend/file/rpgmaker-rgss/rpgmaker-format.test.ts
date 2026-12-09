import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { create_item } from "../../../domain/item";
import { NativeFs } from "../../../native/native-fs";
import {
  ruby_array as a,
  ruby_command as c,
  ruby_integer as n,
  ruby_object as o,
  ruby_string as s,
} from "../../../test/rgss-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { FileFormatService } from "../file-format-service";
import { GameFormat } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { decode, encode, field } from "./marshal";
import { create_rpgmaker_rgss_adapter } from "./rpgmaker-format";
import * as source from "./source";
import { array, bytes, text } from "./value";

it.each([
  ["xp", ".rxdata"],
  ["vx", ".rvdata"],
  ["ace", ".rvdata2"],
] as const)("%s 从目录导入，离线重建并导出，空改动保留原字节", async (_version, extension) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-"));
  const root = path.join(temp.path, "game");
  const data = path.join(root, "Data");
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(root, "Custom"));
  const actors = encode(
    a([{ t: "0" }, o("RPG::Actor", { "@name": s("hero"), "@character_name": s("resource") })]),
  );
  const title = "吸血鬼ノート";
  const ini = Buffer.from(`[Game]\r\nTitle=${title}\r\nScripts=Custom\\Main${extension}\r\n`);
  fs.writeFileSync(path.join(root, "Game.ini"), ini);
  fs.writeFileSync(path.join(root, "Game.exe"), "");
  fs.writeFileSync(
    path.join(root, "Custom/Main" + extension),
    encode(
      a([a([n(1), s("Vocab"), { t: '"', data: deflateSync(Buffer.from('puts "menu", "keep"')) }])]),
    ),
  );
  fs.writeFileSync(
    path.join(data, "System" + extension),
    encode(o("RPG::System", { "@game_title": s(title), "@currency_unit": s("ゴールド") })),
  );
  fs.writeFileSync(path.join(data, "Actors" + extension), actors);
  const script = 'profile = "unfinished\nshow_profile actor';
  fs.writeFileSync(
    path.join(data, "Map001" + extension),
    encode(
      a([
        c(355, [s('profile = "unfinished')]),
        c(655, [s("show_profile actor")]),
        c(355, [s('puts "keep event"')]),
        c(0, []),
      ]),
    ),
  );
  fs.writeFileSync(path.join(data, "Broken" + extension), "broken");

  const service = new FileFormatService(new GameDirectoryOperations(), { target_language: "ZH" });
  expect(
    await service.collect_source_file_entries([
      root,
      path.join(root, "Game.exe"),
      path.join(root, "Game.ini"),
    ]),
  ).toMatchObject([{ file_type: "RPGMAKER_RGSS" }]);
  const prepared = await service.prepare_source(
    (await service.discover_import_sources([{ source_path: root, file_path: "game.zip" }]))[0]!,
  );
  fs.rmSync(root, { recursive: true });

  const result = await service.parse_asset("game.zip", prepared.content, "RPGMAKER_RGSS");
  expect(result.warnings).toMatchObject([
    { code: "internal_file_parse_failed", internal_file_path: "Data/Broken" + extension },
  ]);
  expect(result.items.map((i) => [i.src, FileFormatService.default_status(i)])).toEqual([
    ["hero", "NONE"],
    ["resource", "RULE_SKIPPED"],
    [script, "RULE_SKIPPED"],
    ['puts "keep event"', "RULE_SKIPPED"],
    [title, "RULE_SKIPPED"],
    ["ゴールド", "NONE"],
    ["menu", "RULE_SKIPPED"],
    ["keep", "RULE_SKIPPED"],
  ]);

  const set_dst = (src: string, dst: string, processed = true) => {
    const item = result.items.find((i) => i.src === src)!;
    item.dst = dst;
    if (processed) item.status = "PROCESSED";
  };
  set_dst(title, "吸血鬼笔记", false);
  set_dst("ゴールド", "金币");
  set_dst("menu", "菜单");
  set_dst("keep", "不应写入", false);
  set_dst(script, 'profile = "角色介绍"\nshow_profile actor\n# 译文');
  set_dst("hero", "英雄");

  const output = path.join(temp.path, "output");
  await service.write_items(result.items, {
    source_files: [{ path: "game.zip", file_type: "RPGMAKER_RGSS" }],
    asset_reader: () => Buffer.from(prepared.content),
    paths: { translated_path: output, bilingual_path: path.join(temp.path, "bilingual") },
  });
  expect(
    text(
      field(
        array(decode(fs.readFileSync(path.join(output, "game/Data/Actors" + extension))))[1]!,
        "@name",
      )!,
    ),
  ).toBe("英雄");
  const sys = decode(fs.readFileSync(path.join(output, "game/Data/System" + extension)));
  expect([text(field(sys, "@game_title")!), text(field(sys, "@currency_unit")!)]).toEqual([
    title,
    "金币",
  ]);
  expect(fs.readFileSync(path.join(output, "game/Game.ini")).equals(ini)).toBe(true);
  expect(fs.readFileSync(path.join(output, "game/Data/Broken" + extension), "utf8")).toBe("broken");
  expect(
    inflateSync(
      bytes(
        array(
          array(decode(fs.readFileSync(path.join(output, "game/Custom/Main" + extension))))[0]!,
        )[2]!,
      ),
    ).toString(),
  ).toBe('puts "菜单", "keep"');

  const unchanged = path.join(temp.path, "unchanged");
  await new GameFormat(
    new GameDirectoryOperations(),
    create_rpgmaker_rgss_adapter(),
    new NativeFs(),
  ).write_to_path([], {
    source_files: [{ path: "game.zip", file_type: "RPGMAKER_RGSS" }],
    asset_reader: () => Buffer.from(prepared.content),
    paths: { translated_path: unchanged, bilingual_path: unchanged },
  });
  expect(fs.readFileSync(path.join(unchanged, "game/Data/Actors" + extension)).equals(actors)).toBe(
    true,
  );
});

it.each([false, true])("容器身份仅解析一次，失败=%s 时保留诊断与未改原稿", async (invalid) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-context-"));
  const original = encode(o("RPG::System", { "@currency_unit": s("gold") }));
  const content = write_zip(
    new Map<string, string | Uint8Array>([
      [
        "Game.ini",
        invalid ? "[Game]\nScripts=wrong.rxdata" : "[Game]\nScripts=Data/Scripts.rvdata2",
      ],
      ["Data/System.rvdata2", original],
      ["Data/Map001.rvdata2", original],
      ["Data/Scripts.rvdata2", original],
    ]),
  );
  const read = vi.spyOn(source, "read_rgss_game");
  try {
    const format = new GameFormat(
      new GameDirectoryOperations(),
      create_rpgmaker_rgss_adapter(),
      new NativeFs(),
    );
    const parsed = await format.read_from_stream(content, "game.zip");
    expect(read).toHaveBeenCalledTimes(1);
    if (invalid) {
      expect(parsed.items).toEqual([]);
      expect(parsed.warnings.map((w) => w.internal_file_path)).toEqual([
        "Data/System.rvdata2",
        "Data/Map001.rvdata2",
        "Data/Scripts.rvdata2",
      ]);
    }
    const context = {
      source_files: [{ path: "game.zip", file_type: "RPGMAKER_RGSS" }],
      asset_reader: () => Buffer.from(content),
      paths: { translated_path: temp.path, bilingual_path: temp.path },
    };
    read.mockClear();
    await format.write_to_path([], context);
    expect(read).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(temp.path, "game/Data/System.rvdata2")).equals(original)).toBe(
      true,
    );
    if (invalid) {
      const valid = await format.read_from_stream(
        write_zip(
          new Map<string, string | Uint8Array>([
            ["Game.ini", "[Game]\nScripts=Data/Scripts.rvdata2"],
            ["Data/System.rvdata2", original],
          ]),
        ),
        "game.zip",
      );
      read.mockClear();
      await expect(
        format.write_to_path(
          valid.items.map((i) => create_item({ ...i, dst: "金币", status: "PROCESSED" })),
          context,
        ),
      ).rejects.toMatchObject({ code: "file.invalid_structure" });
      expect(read).toHaveBeenCalledTimes(1);
    } else {
      await format.write_to_path(
        parsed.items.map((i) => create_item({ ...i, dst: "金币", status: "PROCESSED" })),
        context,
      );
      expect(read).toHaveBeenCalledTimes(1);
      await format.read_from_stream(content, "another.zip");
      expect(read).toHaveBeenCalledTimes(2);
    }
  } finally {
    read.mockRestore();
  }
});
