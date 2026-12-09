import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { godot_pack_fixture } from "../../../test/godot-fixture";
import { extract_pack_member, read_pack } from "./pack";

it("PCK v2/3/4 支持相对/绝对/内嵌、同名记录、完整载荷复用与加密目录/成员", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-pack-"));
  const native = new NativeFs();

  for (const version of [2, 3, 4]) {
    for (const [relative, embedded] of [
      [true, false],
      [false, true],
    ] as const) {
      const src = path.join(temp.path, `v${version}-${relative}.pck`);
      const out = path.join(temp.path, `out-${version}-${relative}`);
      fs.writeFileSync(
        src,
        godot_pack_fixture(new Map([["目录/a.txt", Buffer.from("成员")]]), {
          version,
          relative,
          prefix: embedded ? Buffer.alloc(127, 42) : undefined,
        }),
      );
      await using handle = await native.open_file(src, "r");
      const pack = await read_pack(handle);
      expect(pack).toMatchObject({ version, start: embedded ? 127 : 0 });
      await extract_pack_member(handle, pack.members[0]!, out, native);
      expect(fs.readFileSync(out, "utf8")).toBe("成员");
    }
  }

  // 同名目录记录保留顺序与载荷边界。
  const dup = godot_pack_fixture(
    new Map([
      ["a.txt", Buffer.from("first")],
      ["b.txt", Buffer.from("second")],
    ]),
  );
  dup.write("a.txt", dup.indexOf("b.txt"));
  const dup_path = path.join(temp.path, "dup.pck");
  fs.writeFileSync(dup_path, dup);
  await using dup_handle = await native.open_file(dup_path, "r");
  expect((await read_pack(dup_handle)).members.map(({ name, size }) => ({ name, size }))).toEqual([
    { name: "a.txt", size: 5 },
    { name: "a.txt", size: 6 },
  ]);

  // 共享载荷区间：声明一致允许复用，声明冲突拒绝。
  for (const matching of [true, false]) {
    const bytes = godot_pack_fixture(
      new Map([
        ["a", Buffer.from("same")],
        ["b", Buffer.from(matching ? "same" : "diff")],
      ]),
      { version: 3 },
    );
    const first = 104 + bytes.readUInt32LE(100);
    const second_name = first + 36;
    bytes.writeBigUInt64LE(
      bytes.readBigUInt64LE(first),
      second_name + 4 + bytes.readUInt32LE(second_name),
    );
    const p = path.join(temp.path, `shared-${matching}.pck`);
    fs.writeFileSync(p, bytes);
    await using handle = await native.open_file(p, "r");
    if (!matching) await expect(read_pack(handle)).rejects.toThrow("Overlapping PCK payload");
    else {
      const pack = await read_pack(handle);
      const out = path.join(temp.path, "shared-out");
      await extract_pack_member(handle, pack.members[1]!, out, native);
      expect(fs.readFileSync(out, "utf8")).toBe("same");
    }
  }

  // 加密目录与混合加密成员解密，错密钥拒绝。
  const key = Buffer.alloc(32, 37);
  for (const encrypt_directory of [false, true]) {
    const files = new Map([
      ["a", Buffer.from("encrypted member")],
      ["b", Buffer.from("plain")],
    ]);
    const p = path.join(temp.path, `enc-${encrypt_directory}.pck`);
    fs.writeFileSync(
      p,
      godot_pack_fixture(files, {
        version: 4,
        encryption_key: key,
        encrypt_directory,
        encrypted_members: ["a"],
      }),
    );
    await using handle = await native.open_file(p, "r");
    const pack = await read_pack(handle, undefined, key);
    const out = path.join(temp.path, `enc-out-${encrypt_directory}`);
    await extract_pack_member(handle, pack.members[0]!, out, native, undefined, key);
    expect(fs.readFileSync(out).equals(files.get("a")!)).toBe(true);
    if (encrypt_directory)
      await expect(read_pack(handle, undefined, Buffer.alloc(32, 1))).rejects.toThrow("MD5");
  }
});

it("明文目录窗口批量读取、支持长路径并拒绝截断目录", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-window-"));
  const native = new NativeFs();

  const many = new Map(
    Array.from({ length: 1800 }, (_, i) => [`members/${i}.txt`, Buffer.from(String(i))]),
  );
  const many_path = path.join(temp.path, "many.pck");
  native.write_file_sync(many_path, godot_pack_fixture(many, { resource_prefix: false }));
  await using handle = await native.open_file(many_path, "r+");
  const read_spy = vi.spyOn(handle, "read");
  const pack = await read_pack(handle);
  expect(pack.members).toHaveLength(1800);
  expect(read_spy.mock.calls.length).toBeLessThan(many.size);
  const last_out = path.join(temp.path, "last");
  await extract_pack_member(handle, pack.members.at(-1)!, last_out, native);
  expect(native.read_text_file(last_out)).toBe("1799");
  await handle.truncate(110);
  await expect(read_pack(handle)).rejects.toThrow("PCK directory exceeds processing limit");

  const long_path = path.join(temp.path, "long.pck");
  native.write_file_sync(
    long_path,
    godot_pack_fixture(new Map([["a".repeat(65532), Buffer.from("payload")]]), {
      resource_prefix: false,
    }),
  );
  await using long_handle = await native.open_file(long_path, "r");
  expect((await read_pack(long_handle)).members[0]!.name.length).toBe(65532);
});

it("非法路径、结构越界冲突及展开失败（MD5/取消/短读）均拒绝并清理未完成文件", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-invalid-"));
  const native = new NativeFs();
  const p = path.join(temp.path, "bad.pck");

  for (const bad_name of [
    "../escape",
    "a\\b",
    "a:b",
    "NUL.txt",
    "a.",
    "a/../b",
    "/root",
    "backup_lg/a",
    "a\0x",
  ]) {
    fs.writeFileSync(p, godot_pack_fixture(new Map([[bad_name, Buffer.from("x")]])));
    await using handle = await native.open_file(p, "r");
    await expect(read_pack(handle)).rejects.toThrow();
  }

  for (const kind of [
    "case",
    "directory",
    "flags",
    "member-flags",
    "overlap",
    "unsafe-offset",
    "directory-offset",
  ] as const) {
    const files =
      kind === "case"
        ? new Map([
            ["A/a", Buffer.from("x")],
            ["a/b", Buffer.from("y")],
          ])
        : kind === "directory"
          ? new Map([
              ["a", Buffer.from("x")],
              ["a/b", Buffer.from("y")],
            ])
          : new Map([["a", Buffer.from("x")]]);
    const bytes = godot_pack_fixture(files, { version: 3 });
    const record = 104 + bytes.readUInt32LE(100);
    if (kind === "flags") bytes.writeUInt32LE(4, 20);
    if (kind === "member-flags") bytes.writeUInt32LE(1, record + 32);
    if (kind === "overlap") {
      bytes.writeBigUInt64LE(96n, 24);
      bytes.writeBigUInt64LE(0n, record);
    }
    if (kind === "unsafe-offset") bytes.writeBigUInt64LE(2n ** 63n, record);
    if (kind === "directory-offset") bytes.writeBigUInt64LE(1n, 32);
    fs.writeFileSync(p, bytes);
    await using handle = await native.open_file(p, "r");
    await expect(read_pack(handle)).rejects.toThrow();
  }

  for (const kind of ["md5", "cancel", "short-read"] as const) {
    const dest = path.join(temp.path, `dest-${kind}`);
    fs.writeFileSync(p, godot_pack_fixture(new Map([["a", Buffer.from("payload")]])));
    await using handle = await native.open_file(p, "r+");
    const member = (await read_pack(handle)).members[0]!;
    if (kind === "md5") await handle.write(Buffer.from("x"), 0, 1, member.offset);
    if (kind === "short-read") await handle.truncate(member.offset + 1);
    await expect(
      extract_pack_member(
        handle,
        member,
        dest,
        native,
        kind === "cancel" ? AbortSignal.abort() : undefined,
      ),
    ).rejects.toThrow();
    expect(fs.existsSync(dest)).toBe(false);
  }
});
