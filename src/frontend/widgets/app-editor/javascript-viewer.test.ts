import { describe, expect, it } from "vitest";
import { read_javascript_viewer_ranges } from "./javascript-viewer";

describe("read_javascript_viewer_ranges", () => {
  it("按 UTF-16 位置返回有序词法范围", () => {
    const source = 'const f = (a) => "🌸" + 1; // c';
    const ranges = read_javascript_viewer_ranges(source);
    expect(ranges.map(({ start, end, kind }) => [source.slice(start, end), kind])).toEqual(
      expect.arrayContaining([
        ["const", "keyword"],
        ["f", "definition"],
        ['"🌸"', "string"],
        ["1", "number"],
        ["// c", "comment"],
      ]),
    );
    for (let index = 1; index < ranges.length; index++) {
      expect(ranges[index]!.start).toBeGreaterThanOrEqual(ranges[index - 1]!.end);
    }
  });
});
