import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { godot_executable_fixture, godot_pack_fixture } from "../../../test/godot-fixture";
import { BINARY_IO_CHUNK_BYTES } from "../shared/binary";
import { GODOT_CRYPT_HEADER_BYTES } from "./crypt";
import { create_pack_key_finder } from "./key";
import { read_pack, read_pack_header } from "./pack";

// 扫描成本随候选位置数增长，缩小测试块仍让目标横跨两块。
vi.mock(import("../shared/binary"), async (original) => ({
  ...(await original()),
  BINARY_IO_CHUNK_BYTES: 64 * 1024,
}));

it.each(["simd", "pointer", "cross-chunk"] as const)("自动密钥候选与扫描：%s", async (kind) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-key-scan-"));
  const native = new NativeFs();
  const key = Buffer.alloc(32, 91);
  const key_offset = kind === "cross-chunk" ? 1536 + BINARY_IO_CHUNK_BYTES - 16 : 1600;
  const exe = godot_executable_fixture(key, key_offset, kind === "cross-chunk");
  if (kind === "pointer") {
    exe.writeBigUInt64LE(BigInt(0x140000000 + key_offset + 3584), 1536);
    exe.writeInt32LE(1536 - 535, 531);
  }
  const exe_path = path.join(temp.path, "game.exe");
  const pck_path = path.join(temp.path, "game.pck");
  fs.writeFileSync(exe_path, exe);
  fs.writeFileSync(
    pck_path,
    godot_pack_fixture(new Map([["name", Buffer.from("payload")]]), {
      encryption_key: key,
      encrypt_directory: true,
      resource_prefix: false,
    }),
  );
  await using input = await native.open_file(exe_path, "r");
  await using payload = await native.open_file(pck_path, "r");
  const header = await read_pack_header(payload);
  expect(
    await create_pack_key_finder(
      input,
      exe.length,
    )({
      payload,
      offset: header.directory + 4,
      end: header.end,
      kind: "directory",
    }),
  ).toEqual(key);
});

it("任务内密钥复用、重新发现与错误传播（MD5 错配/取消/IO/截断）", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-godot-key-reuse-"));
  const native = new NativeFs();
  const first = Buffer.alloc(32, 19);
  const second = Buffer.alloc(32, 27);
  const exe = godot_executable_fixture(first);
  second.copy(exe, 1700);
  native.write_file_sync(path.join(temp.path, "game.exe"), exe);

  for (const kind of [
    "directory",
    "project",
    "unknown",
    "broken-prefix",
    "digest-mismatch",
  ] as const) {
    await using executable = await native.open_file(path.join(temp.path, "game.exe"), "r");
    const reads = vi.spyOn(executable, "read");
    const find = create_pack_key_finder(executable, exe.length);
    for (const [index, key] of [first, first, second, second].entries()) {
      const directory = kind === "directory";
      const bytes = godot_pack_fixture(
        new Map([
          ["project.binary", Buffer.from(kind === "broken-prefix" ? "BAD!payload" : "ECFGpayload")],
        ]),
        {
          encryption_key: key,
          encrypt_directory: directory,
          encrypted_members: ["project.binary"],
        },
      );
      const pck = path.join(temp.path, "probe.pck");
      native.write_file_sync(pck, bytes);
      await using payload = await native.open_file(pck, "r+");
      const header = await read_pack_header(payload);
      const offset = directory
        ? header.directory + 4
        : (await read_pack(payload)).members[0]!.offset;
      const probe = {
        payload,
        offset,
        end: header.end,
        kind: directory
          ? ("directory" as const)
          : kind === "unknown"
            ? ("unknown" as const)
            : ("project" as const),
      };
      const before_reads = reads.mock.calls.length;
      if (kind === "digest-mismatch" && index === 1) {
        const damaged = offset + GODOT_CRYPT_HEADER_BYTES + 6;
        await payload.write(Buffer.from([bytes[damaged]! ^ 1]), 0, 1, damaged);
        await expect(find(probe)).rejects.toThrow("Could not locate a valid Godot encryption key");
      } else {
        expect(await find(probe)).toEqual(key);
        if (index === 1 || index === 3) expect(reads.mock.calls.length).toBe(before_reads);
      }
    }
  }

  // 复用路径仍传播取消、IO 失败与截断。
  for (const kind of ["cancel", "io", "truncated"] as const) {
    const controller = new AbortController();
    const pck = path.join(temp.path, `err-${kind}.pck`);
    native.write_file_sync(
      pck,
      godot_pack_fixture(new Map([["project.binary", Buffer.from("ECFGpayload")]]), {
        encryption_key: first,
        encrypted_members: ["project.binary"],
      }),
    );
    await using executable = await native.open_file(path.join(temp.path, "game.exe"), "r");
    await using payload = await native.open_file(pck, "r+");
    const pack = await read_pack(payload);
    const find = create_pack_key_finder(executable, exe.length, controller.signal);
    const probe = {
      payload,
      offset: pack.members[0]!.offset,
      end: pack.end,
      kind: "project" as const,
    };
    expect(await find(probe)).toEqual(first);
    if (kind === "cancel") controller.abort(new Error("key scan cancelled"));
    if (kind === "io")
      vi.spyOn(payload, "read").mockRejectedValueOnce(new Error("probe IO failure"));
    if (kind === "truncated") await payload.truncate(probe.offset + 10);
    await expect(find(probe)).rejects.toThrow(
      kind === "cancel"
        ? "key scan cancelled"
        : kind === "io"
          ? "probe IO failure"
          : "Truncated game file",
    );
  }
});
