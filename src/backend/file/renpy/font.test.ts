import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { font_fixture } from "../../../test/font-fixture";
import {
  archive_fixture,
  code_fixture,
  compiled_fixture,
  create_renpy_fixture,
  import_metadata,
} from "../../../test/renpy-fixture";
import { GameFontService } from "../game-font-service";
import { GameFormat, read_game_container } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { GamePrepareWorker } from "../shared/game/prepare-worker";
import { read_export_font, RENPY_DEFAULT_BOLD_FONT, RENPY_DEFAULT_FONT } from "./font";
import {
  RENPY_APP_FONT_BOLD,
  RENPY_APP_FONT_REGULAR,
  RENPY_FONT_FILE,
  RENPY_GENERATED_MARKER,
  RENPY_LANGUAGE_FILE,
  RENPY_STRINGS_FILE,
} from "./generated";
import { create_renpy_adapter } from "./renpy-format";
import { collect_renpy_files, discover_renpy_source } from "./source";

it("自动字体策略按目标语言决定字体与断行", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-font-policy-"));
  fs.writeFileSync(path.join(temp.path, RENPY_APP_FONT_REGULAR), "regular");
  fs.writeFileSync(path.join(temp.path, RENPY_APP_FONT_BOLD), "bold");
  const signal = new AbortController().signal;
  const read = (target_language: string, font?: "none") =>
    read_export_font(
      { target_language, fonts_directory: temp.path, ...(font ? { renpy: { font } } : {}) },
      signal,
    );

  for (const language of ["ZH", "ZH-HANT", "JA", "KO"]) {
    expect((await read(language))?.unicode_linebreak).toBe(true);
  }
  for (const language of ["RU", "AR", "TH", "VI"]) {
    expect((await read(language))?.unicode_linebreak).toBe(false);
  }
  expect(await read("EN")).toBeUndefined();
  expect(await read("ZH", "none")).toBeUndefined();
});

it.each([
  ["RU", {}],
  ["JA", { mode: "tl" }],
  ["EN", {}],
  ["ZH", { font: "none" }],
] as const)("自动字体在 %s 导出中按语言和模式生效", async (language, renpy) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-auto-font-"));
  const native = create_renpy_fixture(temp.path);
  const regular = Buffer.from("regular");
  const bold = Buffer.from("bold");
  native.write_file_sync(path.join(temp.path, RENPY_APP_FONT_REGULAR), regular);
  native.write_file_sync(path.join(temp.path, RENPY_APP_FONT_BOLD), bold);
  const game = (await discover_renpy_source(temp.path, native))!;
  const data = collect_renpy_files(game, native);
  const adapter = create_renpy_adapter({
    target_language: language,
    fonts_directory: temp.path,
    renpy,
  });
  const asset = await new GameFormat(
    new GameDirectoryOperations(),
    adapter,
    native,
  ).create_container(data, "demo.renpy", "", undefined, await import_metadata(game, data, native));
  const { input } = read_game_container(asset, "demo.renpy", true);
  const exported = await adapter.export_files(input, [], new AbortController().signal, {
    file_path: "demo.renpy",
    output_directory: "demo",
    game_files: [
      "game/fonts/dialogue-Bold.otf",
      "game/tl/another/other.ttf",
      "game/cache/ignored.ttf",
    ],
  });
  const outputs = new Map<string, Uint8Array>();
  for await (const { name, bytes } of exported.outputs) outputs.set(name, bytes);

  if (language === "JA") {
    const pack = "game/tl/japanese/";
    const script = Buffer.from(outputs.get(pack + "zz_lg_font.rpy")!).toString();
    expect(outputs.get(pack + "fonts/" + RENPY_APP_FONT_REGULAR)).toEqual(regular);
    expect(outputs.get(pack + "fonts/" + RENPY_APP_FONT_BOLD)).toEqual(bold);
    expect(script).toContain('(u"fonts/dialogue-Bold.otf", True)');
    expect(script).toContain('language "unicode"');
    expect(script).not.toMatch(/other\.ttf|ignored\.ttf/u);
  } else if (language === "RU") {
    expect(outputs.get(RENPY_DEFAULT_FONT)).toEqual(regular);
    expect(outputs.get(RENPY_DEFAULT_BOLD_FONT)).toEqual(bold);
    expect(outputs.get("game/fonts/dialogue-Bold.otf")).toEqual(bold);
    expect(outputs.has(RENPY_FONT_FILE)).toBe(false);
  } else {
    expect([...outputs.keys()].some((name) => name.endsWith(".ttf"))).toBe(false);
  }
});

it.each([false, true])("产品入口合并归档与字体替换事务，译文先写=%s", async (translation_first) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-font-life-"));
  const root = path.join(temp.path, "demo");
  const native = create_renpy_fixture(root);
  const originals = new Map([
    ["fonts/munro.ttf", Buffer.from("%!PS-AdobeFont")],
    ["fonts/body.otf", Buffer.from("OTTO original")],
    ["collection.ttc", Buffer.from("ttcf original")],
  ]);
  native.write_file_sync(path.join(root, "game/fonts/munro.ttf"), "loose Type 1");
  native.write_file_sync(path.join(root, "game/archive.rpa"), archive_fixture(originals));
  native.write_file_sync(
    path.join(root, "game/script.rpyc"),
    code_fixture("config.force_archives = True"),
  );

  const service = new GameFontService(
    new GameDirectoryOperations(),
    new GamePrepareWorker(null, native).run,
    native,
  );
  const request = { game_path: root, font_path: path.join(temp.path, "selected.ttf") };
  const first = font_fixture([{ text: "First" }]);
  const second = font_fixture([{ text: "Second" }]);
  native.write_file_sync(request.font_path, first);
  const format = new GameFormat(new GameDirectoryOperations(), create_renpy_adapter(), native);

  async function translate(): Promise<void> {
    const game = (await discover_renpy_source(root, native))!;
    const data = collect_renpy_files(game, native);
    expect([...data.keys()].some((name) => /\.(?:ttf|otf)$/u.test(name))).toBe(false);
    const asset = await format.create_container(
      data,
      "demo.renpy",
      [...data.keys()].join("\n"),
      undefined,
      await import_metadata(game, data, native),
    );
    await format.write_to_path([], {
      paths: { translated_path: temp.path, bilingual_path: temp.path },
      source_files: [{ path: "demo.renpy", file_type: "RENPY" }],
      asset_reader: () => Buffer.from(asset),
    });
  }

  if (translation_first) await translate();
  const language_before = translation_first
    ? native.read_file(path.join(root, RENPY_LANGUAGE_FILE))
    : null;
  await service.inspect(request);
  await service.apply(request);
  const generated = native.read_file(path.join(root, RENPY_FONT_FILE));
  if (language_before) {
    expect(native.read_file(path.join(root, RENPY_LANGUAGE_FILE)).equals(language_before)).toBe(
      true,
    );
  } else {
    expect(native.exists(path.join(root, RENPY_LANGUAGE_FILE))).toBe(false);
    expect(native.exists(path.join(root, RENPY_STRINGS_FILE))).toBe(false);
  }
  native.write_file_sync(path.join(root, RENPY_FONT_FILE + "c"), compiled_fixture());
  if (!translation_first) await translate();
  expect(native.read_file(path.join(root, RENPY_FONT_FILE)).equals(generated)).toBe(true);

  native.write_file_sync(
    path.join(root, RENPY_FONT_FILE),
    RENPY_GENERATED_MARKER + "\n# previous\n",
  );
  native.write_file_sync(request.font_path, second);
  await service.apply(request);
  for (const name of [
    "game/fonts/munro.ttf",
    "game/fonts/body.otf",
    RENPY_DEFAULT_FONT,
    RENPY_DEFAULT_BOLD_FONT,
  ]) {
    expect(native.read_file(path.join(root, name)).equals(second)).toBe(true);
  }
  expect(native.exists(path.join(root, "game/archive.rpa"))).toBe(false);
  expect(
    native
      .read_file(path.join(root, "game/collection.ttc"))
      .equals(originals.get("collection.ttc")!),
  ).toBe(true);
  expect(native.exists(path.join(root, ".tmp"))).toBe(false);
});

it("字体提交失败恢复原归档和散装文件，并能重试", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-font-rollback-"));
  const root = path.join(temp.path, "demo");
  const native = create_renpy_fixture(root);
  const archive = archive_fixture(new Map([["font.otf", Buffer.from("original")]]));
  native.write_file_sync(path.join(root, "game/archive.rpa"), archive);
  const request = { game_path: root, font_path: path.join(temp.path, "font.ttf") };
  native.write_file_sync(request.font_path, font_fixture([{ text: "Selected" }]));
  const service = new GameFontService(
    new GameDirectoryOperations(),
    new GamePrepareWorker(null, native).run,
    native,
  );
  const rename = native.rename.bind(native);
  const spy = vi.spyOn(native, "rename").mockImplementation((from, to) => {
    if (from.includes(path.join("stage", "game", "zz_lg_font.rpy")))
      throw new Error("font commit failed");
    rename(from, to);
  });
  await expect(service.apply(request)).rejects.toThrow("font commit failed");
  spy.mockRestore();
  expect(native.read_file(path.join(root, "game/archive.rpa")).equals(archive)).toBe(true);
  for (const name of [RENPY_FONT_FILE, RENPY_DEFAULT_FONT, "game/font.otf", ".tmp"]) {
    expect(native.exists(path.join(root, name))).toBe(false);
  }
  await service.apply(request);
  expect(native.exists(path.join(root, "game/archive.rpa"))).toBe(false);
});
