import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  archive_fixture,
  code_fixture,
  compiled_fixture,
  create_renpy_fixture,
} from "../../../test/renpy-fixture";
import { write_game_directory } from "../shared/game/directory";
import { collect_game_file_list } from "../shared/game/source-files";
import { source_digest } from "./compiled";
import { RENPY_APP_FONT_REGULAR, RENPY_GENERATED_MARKER, RENPY_LANGUAGE_FILE } from "./generated";
import { read_member } from "./member";
import { stage_renpy_source } from "./prepare";
import { collect_renpy_files, discover_renpy_source } from "./source";

const run_prepare = async (root: string, native: ReturnType<typeof create_renpy_fixture>) => {
  const game = (await discover_renpy_source(root, native))!;
  return write_game_directory(root, native, (staging) =>
    stage_renpy_source({ game, staging }, native).then((p) => p.changes),
  );
};

it("重新准备保留已安装语言包并只收集原版翻译，按规则处理散装/声明式/递归归档优先级", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-prep-"));

  // 1) 重导入保留已安装语言包但排除出原稿和清单。
  const reimport = path.join(temp.path, "reimport");
  const rfs = create_renpy_fixture(reimport);
  const pack = "game/tl/schinese/";
  const scripts = [RENPY_LANGUAGE_FILE, pack + "scene.rpy", pack + "zz_lg_font.rpy"];
  const installed = [...scripts, pack + "scene.rpyc", pack + "fonts/" + RENPY_APP_FONT_REGULAR];
  for (const n of scripts)
    rfs.write_file_sync(path.join(reimport, n), RENPY_GENERATED_MARKER + "\n");
  rfs.write_file_sync(path.join(reimport, pack + "scene.rpyc"), compiled_fixture());
  rfs.write_file_sync(path.join(reimport, pack + "fonts/" + RENPY_APP_FONT_REGULAR), "font");
  const stock = "game/tl/english/original.rpyc";
  rfs.write_file_sync(path.join(reimport, stock), compiled_fixture());
  const game = (await discover_renpy_source(reimport, rfs))!;
  const { sources } = await stage_renpy_source(
    { game, staging: path.join(temp.path, "stage") },
    rfs,
  );
  expect([...collect_renpy_files(game, rfs, undefined, sources).keys()]).toEqual([
    "game/script.rpyc",
    stock,
  ]);
  const manifest = collect_game_file_list(reimport, rfs, undefined, sources);
  expect(manifest).toContain(stock);
  for (const n of installed) {
    expect(manifest).not.toContain(n);
    expect(rfs.exists(path.join(reimport, n))).toBe(true);
  }

  // 2) 散装优先、缓存忽略、非活动源码保留、原始非 UTF-8 py 保持与幂等。
  const loose = path.join(temp.path, "loose");
  const lfs = create_renpy_fixture(loose, true);
  const raw_py = Buffer.from([0xff, 0, 0x81, 0x23]);
  lfs.write_file_sync(path.join(loose, "game/notes.py"), raw_py);
  lfs.write_file_sync(path.join(loose, "game/cache/ignored.rpa"), "not an archive");
  lfs.write_file_sync(
    path.join(loose, "game/nested/archive.rpa"),
    archive_fixture(
      new Map([
        ["asset.bin", Buffer.from("fragmented resource")],
        ["loose.txt", Buffer.from("archived")],
        ["inactive.rpy", Buffer.from("invalid source")],
        ["packed.py", raw_py],
      ]),
    ),
  );
  lfs.write_file_sync(path.join(loose, "game/loose.txt"), "loose");
  await run_prepare(loose, lfs);
  expect(lfs.read_text_file(path.join(loose, "game/asset.bin"))).toBe("fragmented resource");
  expect(lfs.read_text_file(path.join(loose, "game/loose.txt"))).toBe("loose");
  expect(lfs.exists(path.join(loose, "game/inactive.rpy"))).toBe(false);
  expect(lfs.exists(path.join(loose, "game/nested/archive.rpa"))).toBe(false);
  expect(lfs.read_file(path.join(loose, "game/packed.py")).equals(raw_py)).toBe(true);
  await run_prepare(loose, lfs);

  // 3) 声明式 config.archives 分阶段选择与递归/非递归排序键。
  const phase = path.join(temp.path, "phases");
  const pfs = create_renpy_fixture(phase);
  fs.unlinkSync(path.join(phase, "game/script.rpyc"));
  const initial = code_fixture("config.archives = ['a']\n");
  pfs.write_file_sync(
    path.join(phase, "game/z.rpa"),
    archive_fixture(
      new Map([
        ["script.rpyc", initial],
        ["resource.txt", Buffer.from("z")],
        ["excluded.txt", Buffer.from("x")],
      ]),
    ),
  );
  pfs.write_file_sync(
    path.join(phase, "game/a.rpa"),
    archive_fixture(
      new Map([
        ["script.rpyc", code_fixture("config.archives = ['z']\n")],
        ["resource.txt", Buffer.from("a")],
      ]),
    ),
  );
  await run_prepare(phase, pfs);
  expect(pfs.read_file(path.join(phase, "game/script.rpyc")).equals(initial)).toBe(true);
  expect(pfs.read_text_file(path.join(phase, "game/resource.txt"))).toBe("a");
  expect(pfs.exists(path.join(phase, "game/excluded.txt"))).toBe(false);

  for (const recursive of [false, true]) {
    const dir = path.join(temp.path, `prio-${recursive}`);
    const f = create_renpy_fixture(dir, recursive);
    for (const stem of ["a", "a-more"])
      f.write_file_sync(
        path.join(dir, "game", stem + ".rpa"),
        archive_fixture(new Map([["resource.txt", Buffer.from(stem)]])),
      );
    await run_prepare(dir, f);
    expect(f.read_text_file(path.join(dir, "game/resource.txt"))).toBe(recursive ? "a-more" : "a");
  }
});

it("强制归档覆盖并改写声明，源码摘要校验（含 _ren.py）与非法归档成员在提交前拒绝", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-guards-"));
  for (const context of ["init", "early"] as const) {
    const dir = path.join(temp.path, context);
    const native = create_renpy_fixture(dir);
    native.write_file_sync(
      path.join(dir, "game/script.rpyc"),
      code_fixture(
        "    # config.searchpath = []\n    note = 'config.file_open_callback'\n    config.force_archives = (\n        True\n    )\n",
        context,
      ),
    );
    native.write_file_sync(path.join(dir, "game/resource.txt"), "loose");
    native.write_file_sync(
      path.join(dir, "game/archive.rpa"),
      archive_fixture(new Map([["resource.txt", Buffer.from("archive")]])),
    );
    const broken = code_fixture("    config.archives = [");
    native.write_file_sync(path.join(dir, "game/broken.rpyc"), broken);
    await run_prepare(dir, native);
    expect(native.read_text_file(path.join(dir, "game/resource.txt"))).toBe("archive");
    expect(
      (await read_member(native.read_file(path.join(dir, "game/script.rpyc")), false)).codes[0]
        ?.source,
    ).toBe(
      "    # config.searchpath = []\n    note = 'config.file_open_callback'\n    config.force_archives = False\n",
    );
    expect(native.read_file(path.join(dir, "game/broken.rpyc")).equals(broken)).toBe(true);
    await run_prepare(dir, native);
  }

  const source = Buffer.from('label start:\n    "Hello"\n');
  for (const kind of ["missing", "stale", "valid"] as const) {
    const dir = path.join(temp.path, "dig-" + kind);
    const native = create_renpy_fixture(dir);
    const compiled = path.join(dir, "game/script.rpyc");
    native.write_file_sync(path.join(dir, "game/script.rpy"), source);
    if (kind === "missing") fs.unlinkSync(compiled);
    if (kind === "valid") {
      const bytes = Buffer.from(native.read_file(compiled));
      source_digest(source, "raw", "").copy(bytes, bytes.length - 16);
      native.write_file_sync(compiled, bytes);
      await run_prepare(dir, native);
      expect(native.exists(path.join(dir, "game/script.rpy"))).toBe(false);
    } else {
      await expect(run_prepare(dir, native)).rejects.toThrow(/compiled script/u);
      expect(native.read_file(path.join(dir, "game/script.rpy")).equals(source)).toBe(true);
      expect(native.exists(path.join(dir, "backup_lg"))).toBe(false);
    }
  }

  const ren_dir = path.join(temp.path, "ren");
  const rnative = create_renpy_fixture(ren_dir);
  const engine = path.join(ren_dir, "renpy/script.py");
  rnative.write_file_sync(
    engine,
    rnative.read_text_file(engine) + '\nif fn.endswith("_ren.py"):\n    pass\n',
  );
  const ren_src = Buffer.from("print('source')\n");
  rnative.write_file_sync(path.join(ren_dir, "game/script_ren.py"), ren_src);
  await expect(run_prepare(ren_dir, rnative)).rejects.toThrow("Stale compiled script");
  const compiled = Buffer.from(rnative.read_file(path.join(ren_dir, "game/script.rpyc")));
  source_digest(ren_src, "raw", "").copy(compiled, compiled.length - 16);
  rnative.write_file_sync(path.join(ren_dir, "game/script.rpyc"), compiled);
  await run_prepare(ren_dir, rnative);
  expect(rnative.exists(path.join(ren_dir, "game/script_ren.py"))).toBe(false);

  for (const [entry, message] of [
    ["nested.rpa", "would become active"],
    ["zz_lg_font.rpy", "Reserved Ren'Py resource"],
  ] as const) {
    const dir = path.join(temp.path, entry.replace(/\./gu, "_"));
    const native = create_renpy_fixture(dir, true);
    const archive = archive_fixture(new Map([[entry, Buffer.from("payload")]]));
    const archive_path = path.join(dir, "game/archive.rpa");
    native.write_file_sync(archive_path, archive);
    await expect(run_prepare(dir, native)).rejects.toThrow(message);
    expect(native.read_file(archive_path).equals(archive)).toBe(true);
    expect(native.exists(path.join(dir, "backup_lg"))).toBe(false);
  }
});
