import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { encrypted_media, MEDIA_KEY } from "../../../test/media-fixture";
import { BINARY_IO_CHUNK_BYTES } from "../shared/binary";
import { decrypt_media } from "./media";

it("固定向量、多边界长度载荷解密完整，无效密钥/头部/截断在建文件前拒绝", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-media-"));
  const native = new NativeFs();

  const vec_src = path.join(temp.path, "vec.png_");
  const vec_dst = path.join(temp.path, "vec.png");
  fs.writeFileSync(
    vec_src,
    Buffer.from("5250474d560000000003010000000000ffc9ddd344452c31c1dfaabacdddeefe00", "hex"),
  );
  await decrypt_media(vec_src, vec_dst, MEDIA_KEY, native);
  expect(fs.readFileSync(vec_dst).toString("hex")).toBe("ffd8ffe000104a46494600010100000100");

  for (const length of [0, 1, 15, 16, 17, BINARY_IO_CHUNK_BYTES + 17]) {
    const plain = Buffer.from(Array.from({ length }, (_, i) => (i * 37 + 11) & 255));
    const src = path.join(temp.path, `enc-${length}`);
    const dst = path.join(temp.path, `out-${length}.bin`);
    fs.writeFileSync(src, encrypted_media(plain));
    await decrypt_media(src, dst, MEDIA_KEY, native);
    expect(fs.readFileSync(dst).equals(plain)).toBe(true);
  }

  for (const kind of ["key", "header", "truncated"] as const) {
    let bytes = encrypted_media(Buffer.alloc(16));
    if (kind === "truncated") bytes = bytes.subarray(0, 15);
    if (kind === "header") bytes[0] = 0;
    const src = path.join(temp.path, `bad-${kind}.png_`);
    const dst = path.join(temp.path, `bad-${kind}.png`);
    fs.writeFileSync(src, bytes);
    await expect(
      decrypt_media(src, dst, kind === "key" ? "bad" : MEDIA_KEY, native),
    ).rejects.toThrow();
    expect(fs.existsSync(dst)).toBe(false);
  }
});
