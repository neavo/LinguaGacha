import { expect, it } from "vitest";
import {
  find_agent_reference_ranges,
  format_agent_reference,
  resolve_agent_reference_labels,
  type AgentReference,
} from "./agent-reference";

it("六类引用无损往返，忽略转义/非法/跨行标记", () => {
  const refs: AgentReference[] = [
    { kind: "file", path: 'E:\\原稿 (一)\\角色 "新版".xlsx' },
    { kind: "workspace", path: '资料/角色 (一) "新版".xlsx' },
    { kind: "upload", path: "uploads/原稿.epub" },
    { kind: "skill", name: "review" },
    { kind: "image", path: "uploads/图片.png" },
    { kind: "annotation", selectedText: '原句\n下一行 "引号"', comment: "多行\n批注" },
  ];
  const text = refs.map(format_agent_reference).join(" 与 ");
  const ranges = find_agent_reference_ranges(text);
  expect(ranges.map((r) => r.reference)).toEqual(refs);
  for (const r of ranges) expect(text.slice(r.from, r.to)).toBe(r.marker);

  expect(
    format_agent_reference({ kind: "annotation", selectedText: "原句", comment: " \n " }),
  ).toBe('@annotation("原句")');
  expect(
    find_agent_reference_ranges(
      '\\@skill("hidden") @skill("incomplete @annotation(" ") @annotation("a",\n"b")',
    ),
  ).toEqual([]);
  expect(find_agent_reference_ranges('\\\\@skill("ok")')[0]?.reference).toEqual({
    kind: "skill",
    name: "ok",
  });
});

it("重名路径逐级展开显示，上传名无冲突隐藏随机后缀、冲突时回显完整名", () => {
  const markers = [
    format_agent_reference({ kind: "file", path: "C:\\a\\b\\c.txt" }),
    format_agent_reference({ kind: "workspace", path: "D:\\a\\b\\c.txt" }),
  ].join(" ");
  expect(resolve_agent_reference_labels(find_agent_reference_ranges(markers))).toEqual([
    "C:/a/b/c.txt",
    "D:/a/b/c.txt",
  ]);

  const a = `shot_${"a".repeat(32)}.png`;
  const b = `shot_${"b".repeat(32)}.png`;
  const img = `@image("uploads/${a}")`;
  const up = `@upload_file("uploads/${b}")`;
  expect(resolve_agent_reference_labels(find_agent_reference_ranges(`${img} ${img}`))).toEqual([
    "shot.png",
    "shot.png",
  ]);
  expect(resolve_agent_reference_labels(find_agent_reference_ranges(`${img} ${up}`))).toEqual([
    a,
    b,
  ]);
});
