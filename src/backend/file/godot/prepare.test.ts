import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import {
  build_resource,
  create_godot_fixture,
  godot_executable_fixture,
  godot_pack_fixture,
  godot_project_fixture,
} from "../../../test/godot-fixture";
import { prepare_game_source } from "../shared/game/engines";
import { u32 } from "./binary";
import { GODOT_CRYPT_HEADER_BYTES } from "./crypt";
import { read_pack } from "./pack";
import { stage_godot_source } from "./prepare";
import { read_resource } from "./resource";
import { apply_godot_pack_order, discover_godot_source } from "./source";

const prep_godot = async (dir: string, native: NativeFs) =>
  prepare_game_source(
    { kind: "game", file_type: "GODOT", game: (await discover_godot_source(dir, native))! },
    native,
  );

it("外置/内嵌载体准备、同包胜出、字体回退、启动器保留与重复导入幂等", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-prepare-"));
  for (const kind of ["external", "embedded"] as const) {
    const dir = path.join(temp.path, kind);
    fs.mkdirSync(dir);
    const native = new NativeFs();
    const files = create_godot_fixture();
    files.set("first.txt", Buffer.from("old"));
    files.set("later.txt", Buffer.from("winner"));
    files.set(
      ".godot/imported/font.fontdata",
      build_resource(
        "FontFile",
        new Map([["allow_system_fallback", Buffer.concat([u32(2), u32(0)])]]),
      ),
    );
    const prefix = Buffer.alloc(256, 42);
    const bytes = godot_pack_fixture(files, { prefix: kind === "embedded" ? prefix : undefined });
    bytes.write("first.txt", bytes.indexOf("later.txt"));
    fs.writeFileSync(path.join(dir, kind === "embedded" ? "game.exe" : "game.pck"), bytes);
    const launcher = path.join(dir, "launcher.exe");
    if (kind === "external") fs.writeFileSync(path.join(dir, "game.exe"), prefix);
    else fs.writeFileSync(launcher, "launcher");

    const game = (await discover_godot_source(
      kind === "embedded" ? launcher : path.join(dir, "game.exe"),
      native,
    ))!;
    expect(Boolean(game.embedded)).toBe(kind === "embedded");
    expect(game.executable).toBe(path.join(dir, "game.exe"));

    await prepare_game_source({ kind: "game", file_type: "GODOT", game }, native);
    expect(native.read_text_file(path.join(dir, "first.txt"))).toBe("winner");
    expect(fs.readFileSync(path.join(dir, "game.exe")).equals(prefix)).toBe(true);
    expect(fs.existsSync(path.join(dir, "game.pck"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "backup_lg"))).toBe(false);
    if (kind === "embedded") expect(fs.readFileSync(launcher, "utf8")).toBe("launcher");
    expect(
      read_resource(fs.readFileSync(path.join(dir, ".godot/imported/font.fontdata"))).properties[0]!
        .value.value,
    ).toBe(true);

    const loose = (await discover_godot_source(dir, native))!;
    expect(loose).toMatchObject({ embedded: null, external: [] });
    const spy = vi.spyOn(native, "make_dir_exclusive");
    await prepare_game_source({ kind: "game", file_type: "GODOT", game: loose }, native);
    expect(spy).not.toHaveBeenCalled();
  }
});

it("字体写失败保留原件、载体写失败交付已验资源、被覆盖成员损坏不阻断提交", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-resilience-"));
  const native = new NativeFs();

  const font_dir = path.join(temp.path, "font");
  const font_files = create_godot_fixture();
  const font_name = ".godot/imported/font.fontdata";
  font_files.set(
    font_name,
    build_resource(
      "FontFile",
      new Map([["allow_system_fallback", Buffer.concat([u32(2), u32(0)])]]),
    ),
  );
  native.write_file_sync(path.join(font_dir, "game.pck"), godot_pack_fixture(font_files));
  const write = native.write_file.bind(native);
  const write_sync = native.write_file_sync.bind(native);
  const s1 = vi.spyOn(native, "write_file").mockImplementation(async (f, b) => {
    if (f.endsWith(".fontdata")) {
      await write(f, Buffer.from("partial"));
      throw new Error("font write failed");
    }
    await write(f, b);
  });
  const s2 = vi.spyOn(native, "write_file_sync").mockImplementation((f, b) => {
    if (path.dirname(f).endsWith(path.join(".godot", "imported"))) {
      write_sync(f, Buffer.from("partial"));
      throw new Error("font write failed");
    }
    write_sync(f, b);
  });
  await prep_godot(font_dir, native).finally(() => {
    s1.mockRestore();
    s2.mockRestore();
  });
  expect(native.read_file(path.join(font_dir, font_name)).equals(font_files.get(font_name)!)).toBe(
    true,
  );

  const carrier_dir = path.join(temp.path, "carrier");
  const original = godot_pack_fixture(create_godot_fixture(), {
    prefix: godot_executable_fixture(),
  });
  native.write_file_sync(path.join(carrier_dir, "game.exe"), original);
  const open = native.open_file.bind(native);
  const s3 = vi.spyOn(native, "open_file").mockImplementation(async (f, flags) => {
    if (flags === "wx" && f.endsWith("game.exe")) throw new Error("carrier write failed");
    return open(f, flags);
  });
  let captured: Uint8Array | undefined;
  await prepare_game_source(
    { kind: "game", file_type: "GODOT", game: (await discover_godot_source(carrier_dir, native))! },
    native,
    undefined,
    undefined,
    async (prepared) => {
      expect(prepared.changes).toBeNull();
      expect(prepared.diagnostics).toEqual(
        expect.arrayContaining([expect.objectContaining({ stage: "prepare" })]),
      );
      captured = native.read_file(prepared.sources.files.get("project.binary")!);
    },
  ).finally(() => s3.mockRestore());
  expect(Buffer.from(captured!).equals(create_godot_fixture().get("project.binary")!)).toBe(true);
  expect(native.read_file(path.join(carrier_dir, "game.exe")).equals(original)).toBe(true);
  expect(native.exists(path.join(carrier_dir, "project.binary"))).toBe(false);

  const hidden_dir = path.join(temp.path, "hidden");
  const main = godot_pack_fixture(
    new Map([
      ["project.binary", Buffer.from("base")],
      ["main.gd", Buffer.from("old")],
    ]),
  );
  main[main.length - 16] = 77;
  native.write_file_sync(path.join(hidden_dir, "game.pck"), main);
  native.write_file_sync(
    path.join(hidden_dir, "patch.pck"),
    godot_pack_fixture(new Map([["main.gd", Buffer.from("new")]])),
  );
  await prep_godot(hidden_dir, native);
  expect(native.read_text_file(path.join(hidden_dir, "main.gd"))).toBe("new");
  expect(fs.existsSync(path.join(hidden_dir, "game.pck"))).toBe(false);
});

it("并发提取 IO 失败与取消均等待写入收尾与句柄关闭", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-settle-"));
  for (const kind of ["io", "cancel"] as const) {
    const dir = path.join(temp.path, kind);
    const native = new NativeFs();
    const controller = new AbortController();
    const staging = path.join(dir, "staging");
    const bytes = godot_pack_fixture(
      new Map([
        ["project.binary", godot_project_fixture()],
        ["slow.bin", Buffer.alloc(1024, 1)],
        ["bad.bin", Buffer.alloc(1024, 2)],
      ]),
    );
    native.write_file_sync(path.join(dir, "game.pck"), bytes);
    const game = (await discover_godot_source(dir, native))!;
    await native.make_dir_async(staging);

    const slow_started = Promise.withResolvers<void>();
    const failure_started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const handles: Awaited<ReturnType<NativeFs["open_file"]>>[] = [];
    const open = native.open_file.bind(native);
    vi.spyOn(native, "open_file").mockImplementation(async (f, flags) => {
      const handle = await open(f, flags);
      handles.push(handle);
      if (flags === "wx" && (f.endsWith("slow.bin") || f.endsWith("bad.bin"))) {
        const write = handle.write.bind(handle);
        vi.spyOn(handle, "write").mockImplementation(async (...args: Parameters<typeof write>) => {
          if (f.endsWith("slow.bin")) {
            slow_started.resolve();
            await release.promise;
            return write(...args);
          }
          await slow_started.promise;
          failure_started.resolve();
          if (kind === "cancel") {
            controller.abort(new Error("extraction cancelled"));
            return write(...args);
          }
          throw new Error("extraction IO failure");
        });
      }
      return handle;
    });

    let settled = false;
    const task = stage_godot_source({ game, staging }, native, controller.signal).finally(() => {
      settled = true;
    });
    const assertion =
      kind === "cancel"
        ? expect(task).rejects.toThrow("extraction cancelled")
        : expect(task).resolves.toMatchObject({
            changes: null,
            diagnostics: [expect.objectContaining({ member: "bad.bin" })],
          });
    try {
      await failure_started.promise;
      await setImmediate();
      expect(settled).toBe(false);
    } finally {
      release.resolve();
    }
    await assertion;
    expect(handles.every((h) => h.fd === -1)).toBe(true);
    expect(native.exists(path.join(staging, "bad.bin"))).toBe(false);
    expect(native.read_file(path.join(dir, "game.pck")).equals(bytes)).toBe(true);
  }
});

it("加密目录/成员自动解密与篡改拒绝，以及多包顺序覆盖与空包占位", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-crypt-overlay-"));
  const native = new NativeFs();
  const key = Buffer.alloc(32, 73);
  for (const encrypt_directory of [false, true]) {
    const dir = path.join(temp.path, `crypt-${encrypt_directory}`);
    const files = create_godot_fixture();
    files.set("empty", Buffer.alloc(0));
    native.write_file_sync(
      path.join(dir, "game.exe"),
      godot_pack_fixture(files, {
        prefix: godot_executable_fixture(key),
        version: 4,
        encryption_key: key,
        encrypt_directory,
        resource_prefix: false,
        encrypted_members: ["empty", "project.binary"],
      }),
    );
    await prep_godot(dir, native);
    expect(
      native.read_file(path.join(dir, "project.binary")).equals(files.get("project.binary")!),
    ).toBe(true);
  }

  const bad_dir = path.join(temp.path, "corrupt");
  const bad_bytes = godot_pack_fixture(
    new Map([
      ["project.binary", godot_project_fixture()],
      ["bad.bin", Buffer.alloc(2048, 5)],
    ]),
    { encryption_key: key, encrypted_members: ["project.binary", "bad.bin"] },
  );
  const pck = path.join(bad_dir, "game.pck");
  native.write_file_sync(pck, bad_bytes);
  native.write_file_sync(path.join(bad_dir, "game.exe"), godot_executable_fixture(key));
  await using handle = await native.open_file(pck, "r");
  bad_bytes[
    (await read_pack(handle)).members.find((m) => m.name === "bad.bin")!.offset +
      GODOT_CRYPT_HEADER_BYTES +
      128
  ]! ^= 1;
  native.write_file_sync(pck, bad_bytes);
  await expect(prep_godot(bad_dir, native)).rejects.toThrow("Encrypted PCK MD5 mismatch");
  expect(native.read_file(pck).equals(bad_bytes)).toBe(true);
  expect(native.exists(path.join(bad_dir, ".tmp"))).toBe(false);

  for (const reverse of [false, true]) {
    const dir = path.join(temp.path, `overlay-${reverse}`);
    const main = create_godot_fixture();
    const config = main.get("project.binary")!;
    native.write_file_sync(
      path.join(dir, "game.exe"),
      godot_pack_fixture(main, { prefix: godot_executable_fixture() }),
    );
    for (const [name, text] of [
      ["patch2.pck", "second"],
      ["patch10.pck", "tenth"],
    ] as const) {
      native.write_file_sync(
        path.join(dir, name),
        godot_pack_fixture(
          new Map([
            ["main.gd", Buffer.from(text)],
            ["project.binary", godot_project_fixture()],
          ]),
        ),
      );
    }
    let game = (await discover_godot_source(dir, native))!;
    if (reverse)
      game = apply_godot_pack_order(game, {
        game_root: dir,
        ordered_pcks: ["patch10.pck", "patch2.pck"],
      });
    await prepare_game_source({ kind: "game", file_type: "GODOT", game }, native);
    expect(native.read_text_file(path.join(dir, "main.gd"))).toBe(reverse ? "second" : "tenth");
    expect(native.read_file(path.join(dir, "project.binary")).equals(config)).toBe(true);
    for (const name of ["patch2.pck", "patch10.pck"]) {
      await using h = await native.open_file(path.join(dir, name), "r");
      expect((await read_pack(h)).members).toEqual([]);
    }
    expect((await discover_godot_source(dir, native))!.external).toEqual([]);
  }
});
