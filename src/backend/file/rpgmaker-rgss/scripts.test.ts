import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { read_rgss_script } from "./scripts";
import { write_text } from "./value";

it("脚本按编码声明解压并拒绝超限解压载荷", () => {
  for (const encoding of ["utf8", "cp932"] as const) {
    const source = `# coding: ${encoding}\nputs "選択"\n`;
    expect(read_rgss_script({ t: '"', data: deflateSync(write_text(source, encoding)) })).toEqual({
      source,
      encoding,
    });
  }
  expect(() =>
    read_rgss_script({ t: '"', data: deflateSync(Buffer.alloc(32 * 1024 * 1024 + 1)) }),
  ).toThrow();
});
