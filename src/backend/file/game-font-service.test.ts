import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { font_fixture } from "../../test/font-fixture";
import {
  create_godot_fixture,
  godot_pack_fixture,
  godot_project_fixture,
} from "../../test/godot-fixture";
import { wolf_files } from "../../test/wolf-fixture";
import { wolf_vector, wolf_vectors } from "../../test/wolf-vectors";
import { GameFontService } from "./game-font-service";
import { u32 } from "./godot/binary";
import { read_resource } from "./godot/resource";
import { GameDirectoryOperations } from "./shared/game/game-directory-operations";
import { GamePrepareWorker } from "./shared/game/prepare-worker";

const native = new NativeFs();
const OVERRIDE = '[gui]\ntheme/custom_font="res://lg_font.fontdata"\n';

function write_wolf_game(root: string) {
  const game_root = path.join(root, "game");
  for (const [n, b] of [...wolf_files(), ["Game.exe", "launcher"] as const])
    native.write_file_sync(path.join(game_root, n), b);
  const font_path = path.join(root, "custom.ttf");
  fs.writeFileSync(font_path, font_fixture([{ text: "Custom Gothic" }]));
  return { font_path, game_path: path.join(game_root, "Game.exe"), game_root };
}

describe("GameFontService", () => {
  it("拒绝无效请求、不支持引擎、直接包入口与非 TTF 扩展名且不改动目录", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-font-reject-"));
    const wolf = write_wolf_game(temp.path);
    const execute = vi.fn(new GamePrepareWorker(null, native).run);
    const service = new GameFontService(new GameDirectoryOperations(), execute, native);

    const pck_path = path.join(temp.path, "pck-game/game.pck");
    const pack = godot_pack_fixture(create_godot_fixture());
    native.write_file_sync(pck_path, pack);
    const rgss_root = path.join(temp.path, "rgss-game");
    native.write_file_sync(
      path.join(rgss_root, "Game.ini"),
      "[Game]\nScripts=Data/Scripts.rvdata2",
    );
    native.write_file_sync(path.join(rgss_root, "Data/System.rvdata2"), Buffer.from([4, 8, 48]));

    const bad_fonts = [
      ["broken.ttf", "not a font"],
      ["rejected.otf", font_fixture([{ text: "R" }])],
      ["custom.bin", font_fixture([{ text: "B" }])],
    ] as const;
    const bad_font_paths = bad_fonts.map(([n, b]) => {
      const p = path.join(temp.path, n);
      fs.writeFileSync(p, b);
      return p;
    });
    for (const method of ["inspect", "apply"] as const) {
      await expect(
        service[method]({ font_path: wolf.font_path, game_path: "" }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
      for (const fp of bad_font_paths)
        await expect(
          service[method]({ font_path: fp, game_path: wolf.game_path }),
        ).rejects.toMatchObject({ code: "file.parse_failed" });
      for (const gp of [pck_path, rgss_root, path.join(wolf.game_root, "Data/MapData")]) {
        await expect(
          service[method]({ font_path: wolf.font_path, game_path: gp }),
        ).rejects.toMatchObject({ code: "file.invalid_structure" });
      }
    }
    expect(execute).not.toHaveBeenCalled();
    expect(fs.readFileSync(pck_path).equals(pack)).toBe(true);
    expect(fs.existsSync(path.join(rgss_root, "backup_lg"))).toBe(false);
  });

  it("Godot 外置/内嵌字体接入与重复换字体、禁用覆盖保护及多包排序应用", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-font-godot-"));
    const mapping = Buffer.from(
      '[remap]\nimporter="font_data_dynamic"\ntype="FontFile"\nuid="uid://test"\npath="res://old.fontdata"\n',
    );
    for (const kind of ["pck", "embedded"] as const) {
      const root = path.join(temp.path, kind);
      const files = create_godot_fixture();
      files.set("font.ttf.import", mapping);
      const prefix = Buffer.from("engine prefix");
      const carrier = kind === "pck" ? "game.pck" : "game.exe";
      native.write_file_sync(
        path.join(root, carrier),
        godot_pack_fixture(files, kind === "pck" ? {} : { prefix }),
      );
      const req = { game_path: root, font_path: path.join(temp.path, `${kind}.ttf`) };
      const execute = vi.fn(new GamePrepareWorker(null, native).run);
      const service = new GameFontService(new GameDirectoryOperations(), execute, native);
      for (const family of ["First", "Second"]) {
        const font = font_fixture([{ text: family }]);
        fs.writeFileSync(req.font_path, font);
        await service.inspect(req);
        await service.apply(req);
        expect(fs.readFileSync(path.join(root, "override.cfg"), "utf8")).toBe(OVERRIDE);
        const fb = read_resource(fs.readFileSync(path.join(root, "lg_font.fontdata")))
          .properties[0]!.value.value;
        expect(Buffer.isBuffer(fb) && fb.equals(font)).toBe(true);
        expect(fs.readFileSync(path.join(root, "font.ttf.import"), "utf8")).toBe(
          mapping.toString().replace("res://old.fontdata", "res://lg_font.fontdata"),
        );
        expect(fs.existsSync(path.join(root, ".tmp"))).toBe(false);
      }
      if (kind === "embedded")
        expect(fs.readFileSync(path.join(root, carrier)).equals(prefix)).toBe(true);
      else expect(fs.existsSync(path.join(root, carrier))).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
    }

    const font_path = path.join(temp.path, "font.ttf");
    fs.writeFileSync(font_path, font_fixture([{ text: "Font" }]));
    const worker = new GamePrepareWorker(null, native);
    const service = new GameFontService(new GameDirectoryOperations(), worker.run, native);
    try {
      const empty_root = path.join(temp.path, "empty");
      const files = create_godot_fixture();
      files.set(
        "project.binary",
        godot_project_fixture(
          new Map([
            [
              "application/config/disable_project_settings_override",
              Buffer.concat([u32(1), u32(1)]),
            ],
          ]),
        ),
      );
      const pack = godot_pack_fixture(files);
      native.write_file_sync(path.join(empty_root, "game.pck"), pack);
      await expect(service.apply({ game_path: empty_root, font_path })).rejects.toThrow(
        "No font files found",
      );
      expect(fs.readFileSync(path.join(empty_root, "game.pck")).equals(pack)).toBe(true);

      const multi = path.join(temp.path, "multi");
      for (const [name, text] of [
        ["game.pck", "base"],
        ["patch.pck", "patch"],
      ] as const) {
        native.write_file_sync(
          path.join(multi, name),
          godot_pack_fixture(new Map([...create_godot_fixture(), ["main.gd", Buffer.from(text)]])),
        );
      }
      expect(await service.inspect({ game_path: multi, font_path })).toMatchObject({
        godot_packs: [{ game_root: multi, external_pcks: ["game.pck", "patch.pck"] }],
      });
      await expect(
        service.apply({
          game_path: multi,
          font_path,
          godot_pack_orders: [{ game_root: multi, ordered_pcks: ["game.pck"] }],
        }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
      await service.apply({
        game_path: multi,
        font_path,
        godot_pack_orders: [{ game_root: multi, ordered_pcks: ["patch.pck", "game.pck"] }],
      });
      expect(fs.readFileSync(path.join(multi, "main.gd"), "utf8")).toBe("base");
    } finally {
      await worker.dispose();
    }
  });

  it("WOLF 字体替换支持大小写覆盖、OTTO 头、wolfx 同事务解密与写入期间互斥", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-font-wolf-"));
    const wolf = write_wolf_game(temp.path);
    const mixed_font = path.join(temp.path, "custom.TtF");
    const font_bytes = font_fixture([{ text: "Custom Gothic" }]);
    font_bytes.write("OTTO", 0, "latin1");
    fs.writeFileSync(mixed_font, font_bytes);
    const cipher = path.join(wolf.game_root, "CUSTOM.TTF.wolfx");
    fs.writeFileSync(
      cipher,
      wolf_vector(wolf_vectors.wolfx.find((v) => v.name === "default")!.input),
    );

    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const service = new GameFontService(
      new GameDirectoryOperations(),
      async (task, signal) => {
        entered.resolve();
        await released.promise;
        return new GamePrepareWorker(null, native).run(task, signal);
      },
      native,
    );
    const request = { font_path: mixed_font, game_path: wolf.game_path };
    await expect(service.inspect(request)).resolves.toEqual({ godot_packs: [] });
    const pending = service.apply(request);
    try {
      await entered.promise;
      await expect(service.apply(request)).rejects.toMatchObject({ code: "file.busy" });
      await expect(
        service.inspect({ font_path: mixed_font, game_path: wolf.game_root }),
      ).rejects.toMatchObject({ code: "file.busy" });
    } finally {
      released.resolve();
      await pending;
    }
    expect(fs.readFileSync(path.join(wolf.game_root, "CUSTOM.TTF")).equals(font_bytes)).toBe(true);
    expect(fs.existsSync(cipher)).toBe(false);
    expect(fs.readdirSync(wolf.game_root).filter((n) => n.toLowerCase() === "custom.ttf")).toEqual([
      "CUSTOM.TTF",
    ]);
  });
});
