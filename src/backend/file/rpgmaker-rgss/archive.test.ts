import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { rgss_archive_fixture } from "../../../test/rgss-archive-fixture";
import { BINARY_IO_CHUNK_BYTES } from "../shared/binary";
import { extract_rgss_member, read_rgss_archive } from "./archive";

it("RGSSAD v1/v3 跨分块解密保留 Unicode 路径，块内取消丢弃未写块并释放句柄", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-archive-"));
  const native = new NativeFs();
  const large = Buffer.alloc(BINARY_IO_CHUNK_BYTES + 7).fill(
    Buffer.from(Array.from({ length: 251 }, (_, i) => i)),
  );
  const files = new Map([
    ["Data\\System.rvdata2", Buffer.from([4, 8, 48])],
    ["Graphics/人物.png", large],
    ["empty", Buffer.alloc(0)],
  ]);

  for (const version of [1, 3] as const) {
    const file = path.join(temp.path, `v${version}.rgss`);
    fs.writeFileSync(file, rgss_archive_fixture(version, files));
    await using handle = await native.open_file(file, "r");
    const members = await read_rgss_archive(handle);
    expect(members.map((m) => m.name)).toEqual(
      [...files.keys()].map((n) => n.replaceAll("\\", "/")),
    );
    for (const [index, content] of [...files.values()].entries()) {
      const out = path.join(temp.path, `out-${version}`, members[index]!.name);
      await extract_rgss_member(handle, members[index]!, out, native);
      expect(fs.readFileSync(out).equals(content)).toBe(true);
    }
  }

  // IO 块内取消释放目标句柄且未写块不落盘。
  const cancel_src = path.join(temp.path, "cancel.rgss");
  const cancel_dst = path.join(temp.path, "cancel.bin");
  fs.writeFileSync(
    cancel_src,
    rgss_archive_fixture(3, new Map([["large.bin", Buffer.alloc(BINARY_IO_CHUNK_BYTES + 7, 42)]])),
  );
  await using handle = await native.open_file(cancel_src, "r");
  const member = (await read_rgss_archive(handle))[0]!;
  const controller = new AbortController();
  const read = handle.read.bind(handle);
  Object.assign(handle, {
    read: async (b: Buffer, o: number, l: number, p: number) => {
      const res = await read(b, o, l, p);
      setImmediate(() => setImmediate(() => controller.abort(new Error("cancel computation"))));
      return res;
    },
  });
  await expect(
    extract_rgss_member(handle, member, cancel_dst, native, controller.signal),
  ).rejects.toThrow("cancel computation");
  expect(fs.statSync(cancel_dst).size).toBe(0);
  fs.renameSync(cancel_dst, cancel_dst + ".closed");
});

it("RGSSAD v1/v3 拒绝截断、非法路径、大小写重名、文件目录冲突与载荷重叠", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rgss-invalid-"));
  const native = new NativeFs();
  const file = path.join(temp.path, "bad.rgss");

  for (const version of [1, 3] as const) {
    const invalid = [
      rgss_archive_fixture(version, new Map([["ok", Buffer.from("content")]])).subarray(0, -1),
      ...[
        ["../escape"],
        ["/absolute"],
        ["NUL.txt"],
        [".TMP/file"],
        ["Data/A", "data/a"],
        ["Data", "Data/A"],
      ].map((names) =>
        rgss_archive_fixture(version, new Map(names.map((n) => [n, Buffer.from("x")]))),
      ),
    ];
    if (version === 3) {
      const arch = rgss_archive_fixture(
        3,
        new Map([
          ["a", Buffer.from("data")],
          ["b", Buffer.from("data")],
        ]),
      );
      const key = (arch.readUInt32LE(8) * 9 + 3) >>> 0;
      for (const offset of [12, (arch.readUInt32LE(12) ^ key) >>> 0]) {
        const overlap = Buffer.from(arch);
        overlap.writeUInt32LE((offset ^ key) >>> 0, 29);
        invalid.push(overlap);
      }
    }
    for (const content of invalid) {
      fs.writeFileSync(file, content);
      await using handle = await native.open_file(file, "r");
      await expect(read_rgss_archive(handle)).rejects.toThrow();
    }
  }
});
