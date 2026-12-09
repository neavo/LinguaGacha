import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { NativeFs } from "../../../native/native-fs";
import { create_godot_fixture } from "../../../test/godot-fixture";
import {
  IMAGE_PATCH_FIXTURE,
  IMAGE_PATCH_MASK_FIXTURE,
  image_fixture,
} from "../../../test/image-fixture";
import { compiled_fixture } from "../../../test/renpy-fixture";
import { ruby_array } from "../../../test/rgss-fixture";
import { wolf_files } from "../../../test/wolf-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { encode } from "../../file/rpgmaker-rgss/marshal";
import { write_agent_workspace_sources } from "./sources";

it("普通文本与 IMAGE 原稿按相对路径保留原字节与补丁，拒绝路径逃逸与前缀冲突", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-sources-"));
  const nativeFs = new NativeFs();
  const txt_bytes = Buffer.from([0, 128, 255, 254, 65, 0]);
  const img = image_fixture(["p1"]);
  const img_bytes = img.pack();

  const results = await write_agent_workspace_sources({
    nativeFs,
    sourceRoot: path.join(root.path, "sources"),
    files: [
      { file_path: "资料/文件.txt", file_type: "TXT" },
      { file_path: "manga.image", file_type: "IMAGE" },
    ],
    readAsset: (file_path) => (file_path.endsWith(".txt") ? txt_bytes : img_bytes),
  });
  expect(results.every((r) => r.issues.length === 0)).toBe(true);
  expect(fs.readFileSync(path.join(root.path, "sources/资料/文件.txt"))).toEqual(txt_bytes);
  const base = path.join(root.path, "sources/manga.image");
  expect(fs.readFileSync(path.join(base, "originals/p1.png"))).toEqual(img.original);
  expect(fs.readFileSync(path.join(base, "patches/p1/text.png"))).toEqual(IMAGE_PATCH_FIXTURE);
  expect(fs.readFileSync(path.join(base, "patch-masks/p1/text.png"))).toEqual(
    IMAGE_PATCH_MASK_FIXTURE,
  );

  // 路径逃逸与前缀冲突在任何写入前被拒绝。
  for (const files of [
    [{ file_path: "../outside.txt", file_type: "TXT" }],
    [
      { file_path: "game", file_type: "TXT" },
      { file_path: "game/readme.txt", file_type: "TXT" },
    ],
    [
      { file_path: "game/readme.txt", file_type: "TXT" },
      { file_path: "game", file_type: "TXT" },
    ],
  ]) {
    const clean_root = path.join(root.path, `bad-${files.length}-${files[0]!.file_path.length}`);
    await expect(
      write_agent_workspace_sources({
        nativeFs,
        sourceRoot: clean_root,
        files,
        readAsset: () => Buffer.from("x"),
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(fs.existsSync(clean_root)).toBe(false);
  }
});

it("容器原稿展开保留成员字节、拒绝越界成员，且 RGSS 拒绝与可读视图冲突的成员", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-sources-arc-"));
  const nativeFs = new NativeFs();
  const members = new Map([
    ["data/Broken.json", Buffer.from("{")],
    ["js/plugins/Test.js", Buffer.from([0, 128, 255, 65, 0])],
    ["game_files.txt", Buffer.from("data/Broken.json")],
  ]);
  const valid_zip = write_zip(new Map<string, string | Uint8Array>(members));
  const escape_zip = write_zip(new Map([["../../outside.json", "{}"]]));

  for (const [file_type, file_path] of [
    ["RPGMAKER_MV_MZ", "game.zip.rpgmaker"],
    ["EPUB", "小说/书.epub"],
    ["GENERIC", "data.generic"],
    ["MEDIA", "movie.media"],
  ] as const) {
    const dir = path.join(root.path, file_type);
    await write_agent_workspace_sources({
      nativeFs,
      sourceRoot: dir,
      files: [{ file_path, file_type }],
      readAsset: () => valid_zip,
    });
    for (const [name, bytes] of members) {
      const target =
        name === "game_files.txt" && file_type === "RPGMAKER_MV_MZ"
          ? "game_files.reference.txt"
          : name;
      expect(fs.readFileSync(path.join(dir, file_path, target))).toEqual(bytes);
    }
    await expect(
      write_agent_workspace_sources({
        nativeFs,
        sourceRoot: path.join(dir, "esc"),
        files: [{ file_path: "game.zip", file_type }],
        readAsset: () => escape_zip,
      }),
    ).resolves.toMatchObject([
      { retry: false, issues: [{ asset_path: "game.zip", stage: "archive" }] },
    ]);
    expect(fs.existsSync(path.join(root.path, "outside.json"))).toBe(false);
  }

  for (const original of [
    "Data/System.rvdata2.reference.json",
    "game_files.reference.txt/real.json",
  ]) {
    const rgss_dir = path.join(root.path, `rgss-${original.length}`);
    const content = write_zip(
      new Map<string, string | Uint8Array>([
        ["Game.ini", "[Game]\n"],
        ["Data/System.rvdata2", encode(ruby_array([]))],
        ["Data/Scripts.rvdata2", encode(ruby_array([]))],
        ["game_files.txt", "Game.ini\n"],
        [original, "original"],
      ]),
    );
    await expect(
      write_agent_workspace_sources({
        nativeFs,
        sourceRoot: rgss_dir,
        files: [{ file_path: "game.zip", file_type: "RPGMAKER_RGSS" }],
        readAsset: () => content,
      }),
    ).resolves.toMatchObject([
      { retry: false, issues: [expect.objectContaining({ stage: "reference" })] },
    ]);
    expect(fs.readFileSync(path.join(rgss_dir, "game.zip", original), "utf8")).toBe("original");
  }
});

it.each([
  {
    file_type: "WOLFRPG",
    file_path: "game.wolfrpg",
    members: new Map([...wolf_files(), ["Data/MapData/Broken.mps", Buffer.from("broken")]]),
    broken: "Data/MapData/Broken.mps",
    projection: "Data/BasicData/CommonEvent.dat.reference.json",
    expected: {
      data: { events: [{ commands: [expect.objectContaining({ code: 101, strings: ["原文"] })] }] },
    },
  },
  {
    file_type: "GODOT",
    file_path: "game.godot",
    members: new Map([...create_godot_fixture(), ["broken.scn", Buffer.from("RSRCbroken")]]),
    broken: "broken.scn",
    projection: "main.gdc.reference.json",
    expected: {
      type: "GDSC",
      strings: expect.arrayContaining([expect.objectContaining({ text: "Shared" })]),
    },
  },
  {
    file_type: "RENPY",
    file_path: "game.renpy",
    members: new Map([
      ["game/script.rpyc", compiled_fixture()],
      ["game/broken.rpyc", Buffer.from("broken")],
      [
        "__metadata__.json",
        Buffer.from(
          '{"schema":"linguagacha-renpy-1","engine_version":"8.3.0","python_major":3,"old_substitutions":false,"common":["Common question?"]}',
        ),
      ],
    ]),
    broken: "game/broken.rpyc",
    projection: "game/script.rpyc.reference.json",
    expected: { internal_file_path: "game/script.rpyc", strings: expect.any(Array) },
  },
])(
  "$file_type 保留原件字节并生成可读视图与失败成员诊断",
  async ({ file_type, file_path, members, broken, projection, expected }) => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-sources-engine-"));
    const content = write_zip(new Map<string, string | Uint8Array>(members));
    const report = vi.fn();
    const results = await write_agent_workspace_sources({
      nativeFs: new NativeFs(),
      sourceRoot: root.path,
      files: [{ file_path, file_type }],
      readAsset: () => content,
      report,
    });
    expect(results).toMatchObject([
      {
        retry: false,
        issues: expect.arrayContaining([
          expect.objectContaining({ asset_path: file_path, member_path: broken }),
        ]),
      },
    ]);
    expect(report.mock.calls.map(([, d]) => d.error.message)).toEqual(
      results[0]!.issues.map((i) => i.message),
    );
    for (const [name, bytes] of members) {
      expect(fs.readFileSync(path.join(root.path, file_path, name))).toEqual(bytes);
    }
    expect(fs.existsSync(path.join(root.path, file_path, `${broken}.error.reference.json`))).toBe(
      false,
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(root.path, file_path, projection), "utf8")),
    ).toMatchObject(expected);
  },
);
