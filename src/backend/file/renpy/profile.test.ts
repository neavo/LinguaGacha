import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { create_renpy_fixture } from "../../../test/renpy-fixture";
import { collect_common, read_profile, read_renpy_format_metadata } from "./profile";
import { PythonSession } from "./python-syntax";

it("引擎静态档案按源码形态识别百分号语义、加载顺序、摘要写法与公共字符串", async () => {
  using session = await PythonSession.create();
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-profile-"));
  const native = create_renpy_fixture(temp.path);

  // old_substitutions 仅识别模块级字面赋值。
  for (const [decl, expected] of [
    ["old_substitutions = False", false],
    ["old_substitutions = choose_semantics()", true],
    ["def configure():\n    old_substitutions = False", true],
  ] as const) {
    native.write_file_sync(
      path.join(temp.path, "renpy/config.py"),
      decl + "\nforce_archives = False\n",
    );
    expect((await read_profile(temp.path, native, undefined, session)).old_substitutions).toBe(
      expected,
    );
  }

  // 加载顺序由源码形态决定而非版本号。
  native.write_file_sync(
    path.join(temp.path, "renpy/__init__.py"),
    "version_tuple = (99, 0, 0, 0)",
  );
  expect(await read_profile(temp.path, native, undefined, session)).toMatchObject({
    archives: "top-level",
    script_order: "filename",
  });
  const script_py = path.join(temp.path, "renpy/script.py");
  native.write_file_sync(
    script_py,
    native.read_text_file(script_py) + "\nself.script_files.sort(key=game_key)\n",
  );
  expect((await read_profile(temp.path, native, undefined, session)).script_order).toBe("grouped");

  // 源码摘要按读取与计算成对识别。
  for (const [open, digest, expected] of [
    ['open(rpyfn, "rb")', "hashlib.md5(f.read())", "raw"],
    ['open(rpyfn, "rU", encoding="utf-8")', 'hashlib.md5(f.read().encode("utf-8"))', "universal"],
    ['open(rpyfn, "rU", encoding="utf-8")', "hashlib.md5(f.read())", null],
  ] as const) {
    native.write_file_sync(
      script_py,
      `with ${open} as f:\n    rpydigest = ${digest}.digest()\nrpycdigest = None\nlock = "lock.txt"\n`,
    );
    if (expected)
      expect((await read_profile(temp.path, native, undefined, session)).digest).toBe(expected);
    else
      await expect(read_profile(temp.path, native, undefined, session)).rejects.toThrow(
        "Unknown Ren'Py source digest rule",
      );
  }

  // 忽略注释中的伪规则并拒绝未知归档发现形态。
  native.write_file_sync(
    path.join(temp.path, "renpy/main.py"),
    "# renpy.config.archives.reverse()\n# sorted(os.listdir(directory))\ncustom_loader()",
  );
  await expect(read_profile(temp.path, native, undefined, session)).rejects.toThrow(
    "Unknown Ren'Py archive discovery",
  );

  // 公共字符串排除开发者资源，按需收集旧布局文本。
  native.write_file_sync(
    path.join(temp.path, "renpy/translation/scanstrings.py"),
    `STRING_RE = r'''(?x) (?:_|__|___|_p) \\( ((?:[uU]?"[^"]*"|[uU]?'[^']*')+) \\)'''\nCOMMON_PRIORITIES = [('_developer/', 310, 'dev.rpy'), ('_layout/', 410, 'old.rpy'), ('', 50, 'common.rpy')]\n`,
  );
  native.write_file_sync(
    path.join(temp.path, "renpy/common/00test.rpy"),
    `_p("Common   question?")`,
  );
  native.write_file_sync(
    path.join(temp.path, "renpy/common/_developer/test.rpy"),
    `_("Developer text")`,
  );
  native.write_file_sync(path.join(temp.path, "renpy/common/_layout/test.rpy"), `_("Layout text")`);
  expect(await collect_common(temp.path, native, undefined, false, session)).toEqual([
    "Common   question?",
  ]);
  expect(await collect_common(temp.path, native, undefined, true, session)).toEqual([
    "Common   question?",
    "Layout text",
  ]);
});

it("离线元数据校验必需字段并把历史 null 百分号语义读作 true", () => {
  const metadata = {
    schema: "linguagacha-renpy-1",
    engine_version: "unknown",
    python_major: 2,
    old_substitutions: false,
    common: ["Common"],
  };
  expect(read_renpy_format_metadata(Buffer.from(JSON.stringify(metadata)))).toEqual(metadata);
  expect(
    read_renpy_format_metadata(
      Buffer.from(JSON.stringify({ ...metadata, old_substitutions: null })),
    ).old_substitutions,
  ).toBe(true);
  for (const bad of [
    { engine_version: undefined },
    { old_substitutions: 1 },
    { python_major: 4 },
    { scripts_incomplete: "true" },
  ]) {
    expect(() =>
      read_renpy_format_metadata(Buffer.from(JSON.stringify({ ...metadata, ...bad }))),
    ).toThrow();
  }
});
