import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../../native/native-fs";
import { evb_fixture } from "../../../../test/evb-fixture";
import { BINARY_IO_CHUNK_BYTES } from "../binary";
import { extract_evb_member, read_evb } from "./archive";

it("EVB 识别 PE 节并支持 x64/x86、新旧布局及压缩块表长度校验", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-evb-"));
  const native = new NativeFs();

  // 非 EVB 节返回 null，截断的 EVB 节抛错。
  const pe = evb_fixture(new Map([["data/System.json", Buffer.from("{}")]]));
  const marker = pe.indexOf(Buffer.from(".enigma1"));
  pe.writeUInt32LE(0xffffffff, marker + 16);
  const pe_path = path.join(temp.path, "pe.exe");
  fs.writeFileSync(pe_path, pe);
  {
    await using h = await native.open_file(pe_path, "r");
    await expect(read_evb(h)).rejects.toThrow("Truncated PE section");
  }
  Buffer.from("pck\0\0\0\0\0").copy(pe, marker);
  fs.writeFileSync(pe_path, pe);
  {
    await using h = await native.open_file(pe_path, "r");
    expect(await read_evb(h)).toBeNull();
  }

  // x64/x86 + 7_80/10_70 提取保留原始载荷。
  const files = new Map([
    ["www/.tmp/System.json", Buffer.from('{"gameTitle":"原稿"}')],
    ["空文件", Buffer.alloc(0)],
  ]);
  for (const [x64, variant] of [
    [false, "10_70"],
    [true, "10_70"],
    [false, "7_80"],
    [true, "7_80"],
  ] as const) {
    const src = path.join(temp.path, `evb-${x64}-${variant}.exe`);
    fs.writeFileSync(src, evb_fixture(files, x64, variant));
    await using h = await native.open_file(src, "r");
    const archive = (await read_evb(h))!;
    expect(archive.members.map((m) => m.name)).toEqual([...files.keys()]);
    for (const member of archive.members) {
      const target = path.join(temp.path, `out-${x64}-${variant}`, member.name);
      await extract_evb_member(h, member, target, native);
      expect(fs.readFileSync(target).equals(files.get(member.name)!)).toBe(true);
    }
  }

  // aPLib 压缩块表（短表/长表）解码并核对长度。
  const compressed = Buffer.from(
    "5400686520717569636bec620e726f776ece66ae78806a756d7073ede47665757260743f6c617a79ea64fe67c000",
    "hex",
  );
  for (const short_table of [false, true]) {
    const table = Buffer.alloc(short_table ? 12 : 20);
    table.writeUInt32LE(table.length);
    table.writeUInt32LE(compressed.length, 8);
    const bytes = evb_fixture(new Map([["text.txt", Buffer.concat([table, compressed])]]));
    const name = bytes.indexOf(Buffer.from("text.txt\0", "utf16le"));
    bytes.writeUInt32LE(43, name + Buffer.byteLength("text.txt\0", "utf16le") + 3);
    const p = path.join(temp.path, `block-${short_table}.exe`);
    fs.writeFileSync(p, bytes);
    await using h = await native.open_file(p, "r");
    const member = (await read_evb(h))!.members[0]!;
    const out = path.join(temp.path, `block-${short_table}.txt`);
    await extract_evb_member(h, member, out, native);
    expect(fs.readFileSync(out, "utf8")).toBe("The quick brown fox jumps over the lazy dog");
    await expect(
      extract_evb_member(h, { ...member, size: 42 }, out + ".bad", native),
    ).rejects.toThrow();
  }
});

it.each(["7_80", "10_70"] as const)("EVB %s 大目录与跨块载荷保持完整", async (variant) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-evb-window-"));
  const files = new Map(
    Array.from({ length: 6000 }, (_, i): [string, Buffer] => [
      `${String(i).padStart(4, "0")}-${"name".repeat(16)}`,
      Buffer.from("x"),
    ]),
  );
  files.set(
    "large.bin",
    Buffer.alloc(BINARY_IO_CHUNK_BYTES + 17).fill(
      Buffer.from(Array.from({ length: 251 }, (_, i) => i)),
    ),
  );
  const src = path.join(temp.path, "packed.exe");
  fs.writeFileSync(src, evb_fixture(files, false, variant));
  const native = new NativeFs();
  await using h = await native.open_file(src, "r");
  const archive = (await read_evb(h))!;
  expect(archive.members).toHaveLength(files.size);
  const out = path.join(temp.path, "large.bin");
  await extract_evb_member(h, archive.members.at(-1)!, out, native);
  expect(fs.readFileSync(out).equals(files.get("large.bin")!)).toBe(true);
});

it("拒绝路径越界、保留路径、截断、未知结构及大小写重名 EVB", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-evb-bad-"));
  const native = new NativeFs();
  const src = path.join(temp.path, "bad.exe");
  for (const kind of ["path", "reserved", "truncated", "unknown", "duplicate"] as const) {
    let bytes = evb_fixture(
      new Map(
        kind === "duplicate"
          ? [
              ["safe.txt", Buffer.from("a")],
              ["SAFE.TXT", Buffer.from("b")],
            ]
          : [[kind === "reserved" ? ".TMP/file" : "safe.txt", Buffer.from("a")]],
      ),
    );
    if (kind === "path")
      Buffer.from("../x.txt", "utf16le").copy(
        bytes,
        bytes.indexOf(Buffer.from("safe.txt", "utf16le")),
      );
    if (kind === "truncated") bytes = bytes.subarray(0, bytes.length - 1);
    if (kind === "unknown") bytes.fill(0, 1024, 1150);
    fs.writeFileSync(src, bytes);
    await using h = await native.open_file(src, "r");
    await expect(read_evb(h)).rejects.toThrow();
  }
});
