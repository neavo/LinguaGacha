import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { write_tyrano_app } from "../../../test/tyrano-fixture";
import { collect_tyrano_fonts, tyrano_font_outputs } from "./font";
import type { TyranoSource } from "./source";

const FONT = { bytes: Buffer.from("font"), file_name: "a.ttf", families: ["A"] };

it("重复替换幂等且保留 BOM，自带同名字体文件按冲突处理", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-tyrano-font-"));
  const native = new NativeFs();
  const make_game = (root: string): TyranoSource => ({
    root,
    app: "",
    archive: null,
    syntax: { parser: "modern", keep_space: "" },
  });

  const ok = path.join(temp.path, "ok");
  const bom = "\uFEFF";
  write_tyrano_app(native, ok, { "tyrano/tyrano.css": bom + '@import url("./css/font.css");\n' });
  const game = make_game(ok);
  for (let round = 0; round < 2; round++)
    for (const [name, bytes] of tyrano_font_outputs(game, collect_tyrano_fonts(game, native), FONT))
      native.write_file_sync(path.join(ok, name), bytes);
  expect(native.read_text_file(path.join(ok, "tyrano/tyrano.css"))).toBe(
    bom + '@import url("./css/linguagacha-font.css");\n@import url("./css/font.css");\n',
  );
  expect(native.read_text_file(path.join(ok, "tyrano/css/linguagacha-font.ttf"))).toBe("font");

  const conflict = path.join(temp.path, "conflict");
  write_tyrano_app(native, conflict, { "tyrano/css/linguagacha-font.css": "body {}" });
  expect(() => collect_tyrano_fonts(make_game(conflict), native)).toThrow(
    /conflicts with LinguaGacha font files/u,
  );
});
