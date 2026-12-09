import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { archive_fixture } from "../../../test/renpy-fixture";
import { copy_archive_member, read_archive, read_archive_member } from "./archive";

it("RPA-2/3 读取与流式复制保留前缀并拒绝索引大小写冲突", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-renpy-archive-"));
  const native = new NativeFs();
  const original = Buffer.from("fragmented resource");
  for (const version of [2, 3]) {
    const rpa = path.join(temp.path, `v${version}.rpa`);
    const out = path.join(temp.path, `v${version}.bin`);
    native.write_file_sync(rpa, archive_fixture(new Map([["asset.bin", original]]), version));
    await using input = await native.open_file(rpa, "r");
    await using output = await native.open_file(out, "wx");
    const member = (await read_archive(input)).get("asset.bin")!;
    expect((await read_archive_member(input, member)).equals(original)).toBe(true);
    await copy_archive_member(input, output, member);
    expect(native.read_file(out).equals(original)).toBe(true);
  }

  const conflict = path.join(temp.path, "conflict.rpa");
  native.write_file_sync(
    conflict,
    archive_fixture(
      new Map([
        ["A.txt", Buffer.from("a")],
        ["a.txt", Buffer.from("b")],
      ]),
    ),
  );
  await using input = await native.open_file(conflict, "r");
  await expect(read_archive(input)).rejects.toThrow();
});
