import { describe, expect, it } from "vitest";
import { format_agent_tool_payload } from "./agent-tool-payload";

describe("format_agent_tool_payload", () => {
  it("根级代码字段保持原文并嵌套词法范围，递归展开多层嵌套 JSON 并保留标量类型", () => {
    const code = format_agent_tool_payload(
      [JSON.stringify({ script: "[1, 2]", timeout_seconds: 5, nested: { script: "[3, 4]" } })],
      "script",
    );
    const block = code.ranges.find((r) => r.kind === "text")!;
    expect(code.text.slice(block.start, block.end)).toBe("    [1, 2]");
    expect(
      code.ranges
        .filter((r) => r.start >= block.start && r.end <= block.end)
        .map((r) => [r.kind, code.text.slice(r.start, r.end)]),
    ).toEqual([
      ["text", "    [1, 2]"],
      ["number", "1"],
      ["number", "2"],
    ]);
    expect(code.text).toContain('"timeout_seconds": 5');
    expect(code.text).toContain('"script": [\n      3,\n      4\n    ]');

    const value = {
      nested: JSON.stringify(JSON.stringify({ items: [JSON.stringify({ ok: true })] })),
      strings: ["123", "true", "null", "", "C:\\new\\test"],
      values: [123, false, null, {}, []],
    };
    const expanded = format_agent_tool_payload([JSON.stringify(value)]);
    expect(JSON.parse(expanded.text)).toEqual({ ...value, nested: { items: [{ ok: true }] } });
    expect(
      expanded.ranges
        .filter((r) => r.kind === "property")
        .map((r) => expanded.text.slice(r.start, r.end)),
    ).toContain('"ok"');
  });

  it("多行文本与根级/嵌套字符串统一裁剪首尾空白行并保留缩进和高亮不重叠", () => {
    const raw = '\t \r\n  第一行🌸\r\n\r\n\t  "fake": {\r末行  \n\t ';
    const out = format_agent_tool_payload([
      JSON.stringify({ result: JSON.stringify({ text: raw }), next: 1 }),
    ]);
    const block = out.ranges.find((r) => r.kind === "text")!;
    expect(out.text.slice(block.start, block.end)).toBe(
      '        第一行🌸\n      \n      \t  "fake": {\n      末行  ',
    );
    for (let i = 1; i < out.ranges.length; i++) {
      expect(out.ranges[i]!.start).toBeGreaterThanOrEqual(out.ranges[i - 1]!.end);
    }

    const plain = " \r\n\t一\r\n\r\n  二  \r\t ";
    const expected = { text: "\t一\n\n  二  \n", ranges: [] };
    expect(format_agent_tool_payload([plain])).toEqual(expected);
    expect(format_agent_tool_payload([JSON.stringify(JSON.stringify(plain))])).toEqual(expected);
    expect(
      JSON.parse(
        format_agent_tool_payload([JSON.stringify({ items: ["\n  一  \r\n", " \r\n\t "] })]).text,
      ),
    ).toEqual({
      items: ["  一  ", ""],
    });
  });

  it("多块独立格式化、混合日志与不完整 JSON 保留原文、空输出与空白块区分", () => {
    expect(format_agent_tool_payload([])).toEqual({ text: "", ranges: [] });
    expect(format_agent_tool_payload([""]).text).toBe("\n");
    expect(format_agent_tool_payload(["null"]).text).toBe("null\n");

    const multi = format_agent_tool_payload(["甲\r\n\r\n", " \r\n\t ", "乙\r", '{"ok":true}']);
    expect(multi.text).toBe('甲\n\n乙\n{\n  "ok": true\n}\n');
    expect(multi.ranges.map((r) => multi.text.slice(r.start, r.end))).toEqual(['"ok"', "true"]);

    const log = 'log:\n{"items": [1]}\n';
    expect(format_agent_tool_payload([log])).toEqual({ text: log, ranges: [] });
    const mixed = format_agent_tool_payload([
      JSON.stringify({ incomplete: '{"x":', literal: String.raw`a\nb`, multiline: "a\nb" }),
    ]);
    expect(mixed.text).toContain('"incomplete": "{\\"x\\":"');
    expect(mixed.text).toContain('"literal": "a\\\\nb"');
    expect(mixed.text).toContain("    a\n    b");
  });
});
