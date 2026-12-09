import { expect, it } from "vitest";
import { base, decode, encode } from "./marshal";
import { array, replace_text, text } from "./value";

const aliases = Buffer.from("04085b0849220b736f75726365063a06455440064006", "hex");
const ruby_fixtures = [
  "04085b075b0640067b063a0973656c664007",
  "04085b0b6c2b0b0000000000000000000001006c2d0b00000000000000000000010066063066072d3066086e616e6608696e66",
  "0408753a0a5461626c6509010200ff",
  "04085b0849220b93fa967b8cea063a0d656e636f64696e67221057696e646f77732d33314a49220a6173636969063a0645462207ff00",
  "0408495b0749220a68656c6c6f073a0645543a09407461674922096d657461063b00544006063b066911",
];

it("Ruby Marshal 独立夹具逐字节往返、共享别名局部替换与畸形流拒绝", () => {
  for (const hex of ruby_fixtures) {
    const original = Buffer.from(hex, "hex");
    expect(encode(decode(original)).equals(original)).toBe(true);
  }
  const root = decode(aliases);
  expect(encode(root).equals(aliases)).toBe(true);
  array(root)[0] = replace_text(array(root)[0]!, "中文");
  const out = decode(encode(root));
  expect(array(out).map(text)).toEqual(["中文", "source", "source"]);
  expect(base(array(out)[1]!)).toBe(base(array(out)[2]!));
  expect(base(array(out)[0]!)).not.toBe(base(array(out)[1]!));

  for (const hex of ["04084000", "04083b00", "0408220b61", "04085bfa", "04083000"]) {
    expect(() => decode(Buffer.from(hex, "hex"))).toThrow();
  }
});
