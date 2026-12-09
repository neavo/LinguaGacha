import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPackage } from "@electron/asar";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { write_tyrano_app } from "../../../test/tyrano-fixture";
import {
  build_tyrano_metadata,
  collect_tyrano_files,
  discover_tyrano_source,
  is_tyrano_root,
} from "./source";

it("识别散装目录、入口页覆盖 Config.tjs 固化元数据，并忽略非 Tyrano Electron 归档", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-tyrano-source-"));
  const native = new NativeFs();

  for (const app of ["resources/app", ""]) {
    const root = path.join(temp.path, app === "" ? "flat" : "nested");
    write_tyrano_app(
      native,
      path.join(root, app),
      {
        "data/system/Config.tjs": ";System.title = テスト\n;KeepSpaceInParameterValue = 1\n",
        "data/others/plugin/p/main.js": "",
        "data/others/plugin/p/readme.txt": "",
        "data/image/a.png": "",
      },
      "legacy",
    );
    native.write_file_sync(path.join(root, "Game.exe"), "");
    const game = await discover_tyrano_source(path.join(root, "Game.exe"), native);
    expect(game).toEqual({
      root,
      app,
      archive: null,
      syntax: { parser: "legacy", keep_space: "1" },
    });
    expect(is_tyrano_root(root, native)).toBe(true);
    const local = (name: string) => [app, name].filter(Boolean).join("/");
    expect([...collect_tyrano_files(game!, native).keys()]).toEqual(
      ["data/others/plugin/p/main.js", "data/scenario/first.ks", "data/system/Config.tjs"].map(
        local,
      ),
    );
  }

  const override_root = path.join(temp.path, "override");
  write_tyrano_app(native, override_root, {
    "data/system/Config.tjs": ";KeepSpaceInParameterValue = 1\n",
    "index.html":
      '<input type="hidden" tyrano="config" key="KeepSpaceInParameterValue" value="2" />' +
      '<div tyrano="config" key="KeepSpaceInParameterValue" value="1"></div>' +
      '<input type="hidden" tyrano="config" key="KeepSpaceInParameterValue" value="3" />',
  });
  const overridden = await discover_tyrano_source(override_root, native);
  expect(overridden?.syntax).toEqual({ parser: "modern", keep_space: "3" });
  expect(JSON.parse(Buffer.from(build_tyrano_metadata(overridden!)).toString())).toEqual(
    overridden!.syntax,
  );

  native.write_file_sync(path.join(temp.path, "other-app/index.html"), "");
  await createPackage(
    path.join(temp.path, "other-app"),
    path.join(temp.path, "other/resources/app.asar"),
  );
  expect(await discover_tyrano_source(path.join(temp.path, "other"), native)).toBeNull();
});

it("准备前报告不支持边界：双存、待应用补丁、内置语言表与未知解析器", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-tyrano-boundary-"));
  const native = new NativeFs();
  const cases: Array<
    [string, { app?: boolean; patch?: boolean; files?: Record<string, string> }, RegExp]
  > = [
    ["both", { app: true }, /both resources\/app\.asar and resources\/app/u],
    [
      "patch",
      {
        patch: true,
        files: { "index.html": '<input tyrano="config" key="patch_apply_auto" value="false">' },
      },
      /update patch is pending/u,
    ],
    ["lang", { files: { "data/others/lang/en.json": "{}" } }, /language tables/u],
    [
      "parser",
      { files: { "tyrano/plugins/kag/kag.parser.js": "custom" } },
      /Unsupported TyranoScript parser/u,
    ],
  ];
  for (const [id, setup, error] of cases) {
    const app = path.join(temp.path, `${id}-src`);
    const game = path.join(temp.path, `${id}-game`);
    write_tyrano_app(native, app, setup.files);
    await createPackage(app, path.join(game, "resources/app.asar"));
    if (setup.app) native.make_dir(path.join(game, "resources/app"));
    if (setup.patch) native.write_file_sync(path.join(game, "test.tpatch"), "");
    expect(is_tyrano_root(game, native)).toBe(true);
    await expect(discover_tyrano_source(game, native)).rejects.toThrow(error);
  }
});
