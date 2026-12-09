import { describe, expect, it } from "vitest";
import { JsonTool } from "./json-tool";

describe("JsonTool", () => {
  it("严格解析支持 UTF-8 BOM 与 Python 非有限数，损坏 JSON 抛错，修复路径可容错非标 JSON", async () => {
    expect(
      JsonTool.parseStrict(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"k":"v"}')]),
      ),
    ).toEqual({
      k: "v",
    });
    const non_finite = JsonTool.parseStrict<{
      nan: number;
      pos: number;
      neg: number;
      text: string;
    }>('{"nan":NaN,"pos":Infinity,"neg":-Infinity,"text":"NaN"}');
    expect([Number.isNaN(non_finite.nan), non_finite.pos, non_finite.neg, non_finite.text]).toEqual(
      [true, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "NaN"],
    );

    expect(() => JsonTool.parseStrict('[{"src":"A",}]')).toThrow(SyntaxError);
    await expect(JsonTool.repairParse('[{"src":"A",}]')).resolves.toEqual([{ src: "A" }]);
    expect(JsonTool.stringifyStrict({ id: 1 }, { indent: 2 })).toBe('{\n  "id": 1\n}');
    expect(() => JsonTool.stringifyStrict(undefined)).toThrow(TypeError);
  });
});
