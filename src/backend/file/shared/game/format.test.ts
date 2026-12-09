import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { create_item } from "../../../../domain/item";
import { NativeFs } from "../../../../native/native-fs";
import { read_zip_fixture, write_zip, zip_text } from "../../../../test/zip-fixture";
import { create_rpgmaker_mv_mz_adapter } from "../../rpgmaker-mv-mz/rpgmaker-format";
import { GAME_FILES_MEMBER, GAME_METADATA_MEMBER, GameFormat, read_game_container } from "./format";
import { GameDirectoryOperations } from "./game-directory-operations";

const write_ctx = (out: string, paths: string[], reader: (file: string) => Buffer | null) => ({
  paths: { translated_path: out, bilingual_path: out },
  source_files: paths.map((p) => ({ path: p, file_type: "RPGMAKER_MV_MZ" })),
  asset_reader: reader,
});

it("容器 STORE 固化内存字节、兼容旧清单与保留名、保留坏文件并支持零条目导出", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-game-container-"));
  const native = new NativeFs();
  const format = new GameFormat(
    new GameDirectoryOperations(),
    create_rpgmaker_mv_mz_adapter(),
    native,
  );

  native.write_file_sync(path.join(temp.path, "data/System.json"), "changed on disk");
  const prepared = await format.create_container(
    new Map([
      ["data/Broken.json", Buffer.from("{")],
      ["data/System.json", Buffer.from("{}")],
    ]),
    "game.zip",
    "data/Broken.json\ndata/System.json\nfonts/main.ttf",
  );
  expect(Buffer.from(prepared).readUInt16LE(8)).toBe(0);
  const archive = read_zip_fixture(prepared);
  expect([...archive.keys()]).toEqual(["data/Broken.json", "data/System.json", GAME_FILES_MEMBER]);
  expect(zip_text(archive, "data/System.json")).toBe("{}");
  expect(zip_text(archive, GAME_FILES_MEMBER)).toContain("fonts/main.ttf");

  const parsed = await format.read_from_stream(prepared, "game.zip");
  expect(parsed.items).toEqual([]);
  expect(parsed.warnings).toMatchObject([
    { code: "internal_file_parse_failed", internal_file_path: "data/Broken.json" },
  ]);

  const out = path.join(temp.path, "out");
  native.write_file_sync(path.join(out, "game/custom/patch.json"), "installed patch");
  await format.write_to_path(
    [],
    write_ctx(out, ["game.zip"], () => Buffer.from(prepared)),
  );
  expect(native.read_text_file(path.join(out, "game/data/Broken.json"))).toBe("{");
  expect(native.read_text_file(path.join(out, "game/custom/patch.json"))).toBe("installed patch");
  expect(native.exists(path.join(out, "game", GAME_FILES_MEMBER))).toBe(false);

  const legacy = read_game_container(
    write_zip(
      new Map([
        ["data/System.json", "{}"],
        ["game_files.txt", "legacy list"],
      ]),
    ),
    "old.zip",
  );
  expect(legacy.game_files!.contentSync().toString("utf8")).toBe("legacy list");
  expect([...legacy.members.keys()]).toEqual(["data/System.json"]);

  const meta_zip = write_zip(
    new Map([
      [GAME_METADATA_MEMBER, "ordinary"],
      ["data/file", "data"],
    ]),
  );
  expect(read_game_container(meta_zip, "game.zip").members.has(GAME_METADATA_MEMBER)).toBe(true);
  const declared = read_game_container(meta_zip, "game.zip", true);
  expect(declared.members.has(GAME_METADATA_MEMBER)).toBe(false);
  expect(declared.input.get(GAME_METADATA_MEMBER)!.contentSync().toString("utf8")).toBe("ordinary");
});

it("容器与输出冲突校验拒绝非法路径/大小写/遗漏冲突，成员失败保留异常链", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-game-guard-"));
  const native = new NativeFs();
  const format = new GameFormat(
    new GameDirectoryOperations(),
    create_rpgmaker_mv_mz_adapter(),
    native,
  );

  expect(() => read_game_container(write_zip(new Map([["data/", ""]])), "game.zip")).toThrow(
    expect.objectContaining({ code: "file.invalid_structure" }),
  );
  await expect(
    format.read_from_stream(write_zip(new Map([["../outside.json", "{}"]])), "game.zip"),
  ).rejects.toMatchObject({ code: "file.invalid_structure" });
  for (const names of [["game_files.reference.txt/child"], ["data/a.json", "DATA/b.json"]]) {
    await expect(
      format.create_container(new Map(names.map((n) => [n, Buffer.from("x")])), "game.zip", ""),
    ).rejects.toThrow();
  }

  const item = create_item({
    file_path: "game.rpgmaker",
    file_type: "RPGMAKER_MV_MZ",
    extra_field: {
      rpgmaker_mv_mz: {
        internal_file_path: "data/system.json",
        usage: "text",
        location: { kind: "field" },
      },
    },
  });
  await expect(
    format.write_to_path(
      [item],
      write_ctx(temp.path, ["game.rpgmaker"], () =>
        Buffer.from(write_zip(new Map([["data/System.json", "{}"]]))),
      ),
    ),
  ).rejects.toMatchObject({
    code: "file.invalid_structure",
    public_details: { file: "game.rpgmaker" },
  });
  expect(fs.readdirSync(temp.path)).toEqual([]);

  const cause = new Error("payload unavailable");
  const err = new Error("member parse failed", { cause });
  const adapter = create_rpgmaker_mv_mz_adapter();
  adapter.create_members = async () => ({
    read_file: async () => {
      throw err;
    },
    render: async (c) => c,
  });
  const parsed = await new GameFormat(
    new GameDirectoryOperations(),
    adapter,
    native,
  ).read_from_stream(write_zip(new Map([["data/Broken.json", "{}"]])), "game.zip");
  expect(parsed.warnings).toMatchObject([
    {
      internal_file_path: "data/Broken.json",
      error: {
        message: err.message,
        stack: expect.stringContaining("member parse failed"),
        cause_chain: [expect.objectContaining({ message: cause.message })],
      },
    },
  ]);

  // 资产输出路径/重名/遗漏冲突均在提交前拒绝。
  const ORIG = ["data/file", "original"] as const;
  const conflict_cases: ReadonlyArray<readonly (readonly [string, "original" | "generated"])[]> = [
    [ORIG, ["data/file", "generated"]],
    [ORIG, ["DATA/file", "generated"]],
    [ORIG, ["data/file/extra", "generated"]],
    [ORIG, [GAME_FILES_MEMBER, "generated"]],
    [ORIG, ORIG],
    [ORIG, ["data/other", "original"]],
    [["data/extra", "generated"]],
  ];
  const bytes = write_zip(new Map([["data/file", "original"]]));
  for (const [idx, outputs] of conflict_cases.entries()) {
    const out = path.join(temp.path, `out-${idx}`);
    const f = new GameFormat(
      new GameDirectoryOperations(),
      {
        scope: "asset",
        file_type: "RPGMAKER_MV_MZ",
        read_asset: async () => [],
        export_files: () => ({
          kind: "overwrite",
          outputs: outputs.map(([name, kind]) => ({ name, kind, bytes: Buffer.from(kind) })),
        }),
      },
      new NativeFs(),
    );
    await expect(
      f.write_to_path(
        [],
        write_ctx(out, ["game.rpgmaker"], () => Buffer.from(bytes)),
      ),
    ).rejects.toThrow();
    expect(fs.existsSync(out)).toBe(false);
  }
});

it("按资产提交隔离失败，取消与关闭等待占用清理且不读取后续资产", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-game-commit-stop-"));
  const native = new NativeFs();

  const multi_dir = path.join(temp.path, "multi");
  const multi_format = new GameFormat(
    new GameDirectoryOperations(),
    {
      scope: "member",
      file_type: "RPGMAKER_MV_MZ",
      internal_path: () => "data/file",
      create_members: async () => ({
        read_file: async () => ({ items: [], warnings: [] }),
        render: async (c) => {
          if (Buffer.from(c).toString() === "fail") throw new Error("second asset failed");
          return c;
        },
      }),
    },
    native,
  );
  const assets = new Map([
    ["first.rpgmaker", write_zip(new Map([["data/file", "first output"]]))],
    ["second.rpgmaker", write_zip(new Map([["data/file", "fail"]]))],
    ["third.rpgmaker", write_zip(new Map([["data/file", "third output"]]))],
  ]);
  native.write_file_sync(path.join(multi_dir, "second/keep.txt"), "keep");
  await expect(
    multi_format.write_to_path(
      [],
      write_ctx(multi_dir, [...assets.keys()], (f) => Buffer.from(assets.get(f)!)),
    ),
  ).rejects.toThrow("second asset failed");
  expect(native.read_text_file(path.join(multi_dir, "first/data/file"))).toBe("first output");
  expect(native.read_text_file(path.join(multi_dir, "third/data/file"))).toBe("third output");
  expect(fs.readdirSync(path.join(multi_dir, "second"))).toEqual(["keep.txt"]);

  const stop_dir = path.join(temp.path, "stop");
  const root = path.join(stop_dir, "game");
  native.write_file_sync(path.join(root, "data/System.json"), "original");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = native.write_file.bind(native);
  vi.spyOn(native, "write_file").mockImplementationOnce(async (f, b) => {
    entered.resolve();
    await release.promise;
    await write(f, b);
  });
  const ops = new GameDirectoryOperations();
  const bytes = write_zip(new Map([["data/System.json", "{}"]]));
  const job = new GameFormat(ops, create_rpgmaker_mv_mz_adapter(), native).write_to_path(
    [],
    write_ctx(stop_dir, ["game.rpgmaker"], () => Buffer.from(bytes)),
  );
  const job_rej = expect(job).rejects.toMatchObject({ code: "runtime.disposed" });
  try {
    await entered.promise;
    await expect(ops.run([root], async () => undefined)).rejects.toMatchObject({
      code: "file.busy",
    });
    const stopped = vi.fn();
    const stopping = ops.stop().then(stopped);
    await Promise.resolve();
    expect(stopped).not.toHaveBeenCalled();
    release.resolve();
    await job_rej;
    await stopping;
  } finally {
    release.resolve();
    await Promise.allSettled([job]);
  }
  expect(fs.readFileSync(path.join(root, "data/System.json"), "utf8")).toBe("original");
  expect(fs.existsSync(path.join(root, ".tmp"))).toBe(false);

  const next_dir = path.join(temp.path, "next");
  const ops2 = new GameDirectoryOperations();
  const remove = native.remove_async.bind(native);
  let stopping2: Promise<void> | undefined;
  vi.spyOn(native, "remove_async").mockImplementationOnce(async (f, o) => {
    await remove(f, o);
    stopping2 = ops2.stop();
  });
  const reads: string[] = [];
  await expect(
    new GameFormat(ops2, create_rpgmaker_mv_mz_adapter(), native).write_to_path(
      [],
      write_ctx(next_dir, ["first.rpgmaker", "second.rpgmaker"], (f) => {
        reads.push(f);
        return Buffer.from(bytes);
      }),
    ),
  ).rejects.toMatchObject({ code: "runtime.disposed" });
  await stopping2;
  expect(reads).toEqual(["first.rpgmaker"]);
  expect(fs.readdirSync(next_dir)).toEqual(["first"]);
});
