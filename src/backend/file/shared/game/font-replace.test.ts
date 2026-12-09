import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../../native/native-fs";
import { evb_fixture } from "../../../../test/evb-fixture";
import { font_fixture } from "../../../../test/font-fixture";
import { encrypted_media, MEDIA_KEY, png_fixture } from "../../../../test/media-fixture";
import { wolf_archive_fixture } from "../../../../test/wolf-archive-fixture";
import { wolf_files, wolf_game } from "../../../../test/wolf-fixture";
import { FileFormatService } from "../../file-format-service";
import { discover_rpgmaker_source } from "../../rpgmaker-mv-mz/source";
import { read_wolf_game } from "../../wolfrpg/game-data";
import { discover_wolf_source } from "../../wolfrpg/source";
import type { GameSource } from "./engines";
import { read_font_family_names } from "./font-name";
import { replace_game_font } from "./font-replace";
import { GameDirectoryOperations } from "./game-directory-operations";
import { GamePrepareWorker } from "./prepare-worker";

const FONT = font_fixture([{ text: "Custom Gothic" }]);
const native = new NativeFs();

async function replace(
  root: string,
  files: ReadonlyMap<string, Buffer | string>,
  font = FONT,
  source = root,
): Promise<void> {
  for (const [name, bytes] of files) native.write_file_sync(path.join(root, name), bytes);
  const wolf = await discover_wolf_source(source, native);
  const game: GameSource = wolf
    ? { kind: "game", file_type: "WOLFRPG", game: wolf }
    : {
        kind: "game",
        file_type: "RPGMAKER_MV_MZ",
        game: (await discover_rpgmaker_source(source, native))!,
      };
  await replace_game_font(
    game,
    { bytes: font, file_name: "custom.ttf", families: read_font_family_names(font) },
    native,
    new GamePrepareWorker(null, native).run,
  );
}

const read_font_fields = (file: string) =>
  (read_wolf_game(fs.readFileSync(file)).details as { fields: Record<number, string> }).fields;

it("WOLF 归档与字体替换一次提交，并按 UTF-8/CP932 选定族名或拒绝不可存储字体", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-font-wolf-"));
  const archive = await wolf_archive_fixture(
    new Map([...wolf_files()].map(([name, bytes]): [string, Buffer] => [name.slice(5), bytes])),
  );
  const arch_dir = path.join(temp.path, "arch");
  await replace(
    arch_dir,
    new Map<string, Buffer | string>([
      ["Data.wolf", archive],
      ["CUSTOM.TTF", "old"],
    ]),
  );
  expect(fs.existsSync(path.join(arch_dir, "Data.wolf"))).toBe(false);
  expect(read_font_fields(path.join(arch_dir, "Data/BasicData/Game.dat"))).toMatchObject({
    3: "Custom Gothic",
    4: "Custom Gothic",
    5: "Custom Gothic",
    6: "Custom Gothic",
  });
  expect(fs.readFileSync(path.join(arch_dir, "CUSTOM.TTF")).equals(FONT)).toBe(true);

  for (const [tag, utf8, names, expected] of [
    ["en-first", true, [{ text: "カスタム", language: 0x0411 }, { text: "Custom" }], "Custom"],
    [
      "cp932-skip",
      false,
      [
        { text: "나눔고딕", language: 0x0412 },
        { text: "カスタム", language: 0x0411 },
      ],
      "カスタム",
    ],
    ["cp932-fail", false, [{ text: "나눔고딕", language: 0x0412 }], null],
  ] as const) {
    const dir = path.join(temp.path, tag);
    const files = wolf_files();
    files.set("Data/BasicData/Game.dat", wolf_game(14, utf8));
    const game_file = path.join(dir, "Data/BasicData/Game.dat");
    const pending = replace(dir, files, font_fixture(names));
    if (expected !== null) {
      await pending;
      expect(read_font_fields(game_file)[4]).toBe(expected);
    } else {
      await expect(pending).rejects.toThrow("Font name cannot be stored");
      expect(fs.readFileSync(game_file).equals(wolf_game(14, false))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".tmp"))).toBe(false);
    }
  }
});

it("MV 媒体解密与 MZ EVB 展开与字体替换一次提交，支持反复导入和更换字体", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-font-rm-"));

  // MV 媒体解密 + 字体覆盖 + CSS 保留。
  const mv = path.join(temp.path, "mv");
  const css = '@font-face { font-family: GameFont; src: url("b.woff") format("woff"); }';
  await replace(
    mv,
    new Map<string, Buffer | string>([
      [
        "www/data/System.json",
        JSON.stringify({ gameTitle: "MV", hasEncryptedImages: true, encryptionKey: MEDIA_KEY }),
      ],
      ["www/js/rpg_core.js", "// fixture"],
      ["www/img/a.rpgmvp", encrypted_media(png_fixture())],
      ["www/fonts/gamefont.css", css],
      ["www/fonts/a.ttf", "old a"],
      ["www/fonts/b.woff", "old b"],
    ]),
  );
  expect(fs.readFileSync(path.join(mv, "www/img/a.png")).equals(png_fixture())).toBe(true);
  expect(fs.readFileSync(path.join(mv, "www/fonts/b.woff")).equals(FONT)).toBe(true);
  expect(fs.readFileSync(path.join(mv, "www/fonts/gamefont.css"), "utf8")).toBe(css);

  // MZ EVB 展开 + 字体覆盖 + 反复导入换字体。
  const mz = path.join(temp.path, "mz");
  const packed = evb_fixture(
    new Map([
      [
        "data/System.json",
        Buffer.from(
          JSON.stringify({ gameTitle: "MZ", hasEncryptedImages: true, encryptionKey: MEDIA_KEY }),
        ),
      ],
      ["js/rmmz_core.js", Buffer.from("// fixture")],
      ["img/a.png_", encrypted_media(png_fixture())],
      ["fonts/main.woff2", Buffer.from("old main")],
      ["Game.exe", Buffer.from("embedded launcher")],
    ]),
  );
  await replace(mz, new Map([["Game.exe", packed]]), FONT, path.join(mz, "Game.exe"));
  expect(fs.readFileSync(path.join(mz, "fonts/main.woff2")).equals(FONT)).toBe(true);
  expect(fs.readFileSync(path.join(mz, "img/a.png")).equals(png_fixture())).toBe(true);

  const service = new FileFormatService(
    new GameDirectoryOperations(),
    { target_language: "ZH" },
    native,
  );
  await service.prepare_source((await service.collect_source_file_entries([mz]))[0]!);
  const next_font = font_fixture([{ text: "Second Font With Longer Name" }]);
  await replace(mz, new Map(), next_font);
  expect(fs.readFileSync(path.join(mz, "fonts/main.woff2")).equals(next_font)).toBe(true);
});

it.each(["commit", "cancel"] as const)("字体修改 %s 失败时原子恢复原游戏", async (phase) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-font-failure-"));
  const local = new NativeFs();
  const originals = new Map([
    ["data/System.json", JSON.stringify({ hasEncryptedImages: true, encryptionKey: MEDIA_KEY })],
    ["js/rmmz_core.js", "// fixture"],
    ["fonts/main.ttf", "old font"],
    ["img/a.png", "old plaintext"],
  ]);
  for (const [name, text] of originals) local.write_file_sync(path.join(temp.path, name), text);
  const encrypted = path.join(temp.path, "img/a.png_");
  local.write_file_sync(encrypted, encrypted_media(png_fixture()));
  const source: GameSource = {
    kind: "game",
    file_type: "RPGMAKER_MV_MZ",
    game: (await discover_rpgmaker_source(temp.path, local))!,
  };
  const controller = new AbortController();
  const rename = local.rename.bind(local);
  vi.spyOn(local, "rename").mockImplementation((from, to) => {
    const removing = from === encrypted && to.includes(path.sep + "rollback" + path.sep);
    if (removing && phase === "commit") throw new Error("commit failure");
    rename(from, to);
    if (removing) controller.abort(new Error("cancel failure"));
  });
  await expect(
    replace_game_font(
      source,
      { bytes: FONT, file_name: "custom.ttf", families: ["Custom Gothic"] },
      local,
      new GamePrepareWorker(null, local).run,
      controller.signal,
    ),
  ).rejects.toThrow(phase + " failure");
  for (const [name, text] of originals)
    expect(fs.readFileSync(path.join(temp.path, name), "utf8")).toBe(text);
  expect(fs.readFileSync(encrypted).equals(encrypted_media(png_fixture()))).toBe(true);
  expect(fs.existsSync(path.join(temp.path, ".tmp"))).toBe(false);
});
