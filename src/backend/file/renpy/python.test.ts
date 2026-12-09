import { expect, inject, it } from "vitest";
import { decode_python, encode_python, paragraph_text } from "./python";
import { configure_python_parser, PythonSession } from "./python-syntax";

configure_python_parser(inject("appResources").backendParsersDirectory);

it("_p 段落语义、Unicode 往返编码与不支持字面量拒绝", async () => {
  for (const [src, expected] of [
    ["A  B", "A  B"],
    ["A{p}\nB", "A{p}B"],
    ["A{p=1.0}\n B", "A{p=1.0}B"],
    ["\n A\n B\n\n C\n", "A B\n\nC"],
    ["\n\nA\n\n", "\n\nA\n\n"],
  ] as const) {
    expect(paragraph_text(src)).toBe(expected);
  }

  using session = await PythonSession.create();
  for (const text of [
    '中文🙂 "quote" \\',
    "first\nsecond\tline",
    "{#context} [a[0]] 25%",
    "\x07\b\f\r",
  ]) {
    expect(
      (await session.analyze({ source: encode_python(text), mode: "eval" })).constants[0]?.value,
    ).toBe(text);
  }

  for (const [prefix, body, python2] of [
    ["", "\\xe7", true],
    ["", "\\u0061", true],
    ["ur", "\\u0061", false],
    ["u", "\\N{LATIN SMALL LETTER A}", false],
  ] as const) {
    expect(() => decode_python({ prefix, body }, python2)).toThrow();
  }
});
