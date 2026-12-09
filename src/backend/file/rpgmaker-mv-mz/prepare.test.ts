import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { evb_fixture } from "../../../test/evb-fixture";
import { encrypted_media, MEDIA_KEY } from "../../../test/media-fixture";
import { prepare_game_source } from "../shared/game/engines";
import { discover_sources } from "../source-discovery";
import { stage_rpgmaker_source } from "./prepare";
import { discover_rpgmaker_source, type RPGMakerSource } from "./source";

const prepare_source = (game: RPGMakerSource, native: NativeFs) =>
  prepare_game_source({ kind: "game", file_type: "RPGMAKER_MV_MZ", game }, native);

const PLAIN = Buffer.from("ffd8ffe000104a464946", "hex");
const SYSTEM =
  '{"gameTitle":"原稿","hasEncryptedImages":true,"hasEncryptedAudio":false,"encryptionKey":"' +
  MEDIA_KEY +
  '","large":9007199254740993,"negative":-0}';

function fixture(root: string, packed: boolean): string {
  const files = new Map([
    ["www/data/System.json", Buffer.from(SYSTEM)],
    ["www/js/rpg_core.js", Buffer.from("// fixture")],
    ["www/img/a.rpgmvp", encrypted_media(PLAIN)],
    ["www/img/a.png", Buffer.from("old plaintext")],
  ]);
  if (packed) {
    const source = path.join(root, "Selected.exe");
    files.set("Selected.exe", Buffer.from("embedded launcher"));
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(source, evb_fixture(files));
    return source;
  }
  for (const [name, bytes] of files) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  return root;
}

it("散装/EVB 准备解密媒体、保留数值字面量、覆盖同名散装密文、尊重显式散装启动器且幂等", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-mv-prepare-"));
  const native = new NativeFs();

  for (const packed of [false, true]) {
    const dir = path.join(temp.path, packed ? "packed" : "loose");
    if (packed) {
      fixture(dir, false);
      fs.writeFileSync(path.join(dir, "www/img/a.rpgmvp"), "invalid loose media");
    }
    const source = fixture(dir, packed);
    if (!packed) fs.writeFileSync(path.join(dir, "www/data/System.json"), "\uFEFF" + SYSTEM);
    const original = packed ? fs.readFileSync(source) : null;

    await prepare_source((await discover_rpgmaker_source(source, native))!, native);
    expect(fs.readFileSync(path.join(dir, "www/img/a.png")).equals(PLAIN)).toBe(true);
    expect(fs.existsSync(path.join(dir, "www/img/a.rpgmvp"))).toBe(false);
    if (packed) expect(fs.readFileSync(source).equals(original!)).toBe(false);
    const system = fs.readFileSync(path.join(dir, "www/data/System.json"), "utf8");
    expect(system).toContain('"hasEncryptedImages":false');
    expect(system).toContain('"large":9007199254740993');
    expect(system).toContain('"negative":-0');

    const mtime = fs.statSync(path.join(dir, "www/img/a.png")).mtimeMs;
    await prepare_source((await discover_rpgmaker_source(source, native))!, native);
    expect(fs.statSync(path.join(dir, "www/img/a.png")).mtimeMs).toBe(mtime);
  }

  // 显式选择同目录散装启动器不触碰旁边的 EVB。
  const explicit_dir = path.join(temp.path, "explicit");
  fixture(explicit_dir, false);
  const packed_exe = fixture(explicit_dir, true);
  const packed_before = fs.readFileSync(packed_exe);
  const unpacked = path.join(explicit_dir, "Unpacked.exe");
  fs.writeFileSync(unpacked, "unpacked launcher");
  const game = (await discover_rpgmaker_source(unpacked, native))!;
  expect(game.executable).toBeUndefined();
  await prepare_source(game, native);
  expect(fs.readFileSync(packed_exe).equals(packed_before)).toBe(true);
  expect(fs.readFileSync(path.join(explicit_dir, "www/img/a.png")).equals(PLAIN)).toBe(true);
});

it("按 System.json 开关精确限定解密范围，保留未启用类别与范围外资源", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-mv-scope-"));
  const native = new NativeFs();

  // 仅启用音频加密（含空载荷与异格式音频），保留图片。
  const audio_dir = path.join(temp.path, "audio");
  fixture(audio_dir, false);
  native.write_file_sync(
    path.join(audio_dir, "www/data/System.json"),
    JSON.stringify({
      hasEncryptedImages: false,
      hasEncryptedAudio: true,
      encryptionKey: MEDIA_KEY,
    }),
  );
  const audio_cases = [
    ["a.rpgmvo", "a.ogg", Buffer.from("ID3 tagged mp3 frames")],
    ["b.ogg_", "b.ogg", Buffer.alloc(0)],
    ["c.rpgmvm", "c.m4a", Buffer.from("ordinary audio payload")],
  ] as const;
  for (const [name, , plain] of audio_cases) {
    native.write_file_sync(path.join(audio_dir, "www/audio", name), encrypted_media(plain));
  }
  await prepare_source((await discover_rpgmaker_source(audio_dir, native))!, native);
  for (const [name, out, plain] of audio_cases) {
    expect(fs.readFileSync(path.join(audio_dir, "www/audio", out)).equals(plain)).toBe(true);
    expect(fs.existsSync(path.join(audio_dir, "www/audio", name))).toBe(false);
  }
  expect(
    fs.readFileSync(path.join(audio_dir, "www/img/a.rpgmvp")).equals(encrypted_media(PLAIN)),
  ).toBe(true);
  expect(
    JSON.parse(fs.readFileSync(path.join(audio_dir, "www/data/System.json"), "utf8")),
  ).toMatchObject({
    hasEncryptedImages: false,
    hasEncryptedAudio: false,
  });

  // 全关闭时所有历史双份与范围外文件原样保留。
  const disabled_dir = path.join(temp.path, "disabled");
  fixture(disabled_dir, false);
  native.write_file_sync(
    path.join(disabled_dir, "www/data/System.json"),
    SYSTEM.replace('"hasEncryptedImages":true', '"hasEncryptedImages":false'),
  );
  const untouched = new Map([
    ["www/audio/a.rpgmvo", Buffer.from("disabled audio")],
    ["www/img/unknown._png", Buffer.from("unsupported extension")],
    ["outside.rpgmvp", encrypted_media(PLAIN)],
    ["www/img/a.rpgmvp", encrypted_media(PLAIN)],
  ]);
  for (const [name, bytes] of untouched)
    native.write_file_sync(path.join(disabled_dir, name), bytes);
  await prepare_source((await discover_rpgmaker_source(disabled_dir, native))!, native);
  for (const [name, bytes] of untouched)
    expect(fs.readFileSync(path.join(disabled_dir, name)).equals(bytes)).toBe(true);
});

it("媒体损坏、提交失败与多密文冲突均原子回滚，EVB 身份变更在暂存前拒绝", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-mv-fail-"));

  for (const kind of ["media", "commit", "collision"] as const) {
    const dir = path.join(temp.path, kind);
    const source = fixture(dir, false);
    const native = new NativeFs();
    if (kind === "media") fs.writeFileSync(path.join(dir, "www/img/b.rpgmvp"), "broken");
    if (kind === "collision")
      native.write_file_sync(path.join(dir, "www/img/a.png_"), encrypted_media(PLAIN));
    if (kind === "commit") {
      const rename = native.rename.bind(native);
      vi.spyOn(native, "rename").mockImplementation((from, to) => {
        if (
          from === path.join(dir, "www/img/a.rpgmvp") &&
          to.includes(path.sep + "rollback" + path.sep)
        ) {
          throw new Error("commit failure");
        }
        rename(from, to);
      });
    }
    await expect(
      prepare_source((await discover_rpgmaker_source(source, native))!, native),
    ).rejects.toThrow();
    expect(fs.readFileSync(path.join(dir, "www/data/System.json"), "utf8")).toBe(SYSTEM);
    expect(fs.readFileSync(path.join(dir, "www/img/a.png"), "utf8")).toBe("old plaintext");
    expect(fs.existsSync(path.join(dir, ".tmp"))).toBe(false);
  }

  // worker 打开 EVB 后重新核对引擎身份变更。
  const id_dir = path.join(temp.path, "identity");
  const native = new NativeFs();
  const exe = path.join(id_dir, "Game.exe");
  native.write_file_sync(
    exe,
    evb_fixture(
      new Map([
        ["data/System.json", Buffer.from("{}")],
        ["js/rmmz_core.js", Buffer.from("// mz")],
      ]),
    ),
  );
  const open = vi.spyOn(native, "open_file");
  const entry = (await discover_sources([exe], native))[0]!;
  expect(open.mock.calls.filter(([file]) => file === exe)).toHaveLength(1);
  if (entry.source.kind !== "game" || entry.source.file_type !== "RPGMAKER_MV_MZ")
    throw new Error("Missing game");
  const staging = path.join(id_dir, "stage");
  fs.mkdirSync(staging);
  native.write_file_sync(
    exe,
    evb_fixture(
      new Map([
        ["www/data/System.json", Buffer.from("{}")],
        ["www/js/rpg_core.js", Buffer.from("// mv")],
      ]),
    ),
  );
  await expect(stage_rpgmaker_source({ game: entry.source.game, staging }, native)).rejects.toThrow(
    "identity changed",
  );
  expect(fs.readdirSync(staging)).toEqual([]);
});
