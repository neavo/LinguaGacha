import { expect, it } from "vitest";
import { wolf_literal } from "../../../test/wolf-fixture";
import { compress_lz4, decompress_lz4 } from "./lz4";

it("LZ4 压缩解压往返覆盖多边界长度并拒绝畸形流", () => {
  for (const length of [0, 1, 14, 15, 270, 65536, 131072]) {
    const bytes = Buffer.from(Array.from({ length }, (_, i) => i % 251));
    expect(decompress_lz4(wolf_literal(bytes), length).equals(bytes)).toBe(true);
    const packed = compress_lz4(bytes);
    expect(decompress_lz4(packed, length).equals(bytes)).toBe(true);
    if (length > 1000) expect(packed.length).toBeLessThan(length);
  }
  for (const bytes of [[0, 0, 0], [240], [0, 255, 255], [16], [1, 1, 0]]) {
    expect(() => decompress_lz4(Buffer.from(bytes), 8)).toThrow();
  }
});
