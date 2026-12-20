import { expect, it } from "vitest";
import { find_agent_reference_ranges } from "@shared/agent-reference";
import { format_agent_reference_parts } from "./agent-reference-display";

it("批注的选文和评论可分别省略，拼回后仍能解析含引号和反斜杠的单行引用", () => {
  const selectedText = '他说 "继续"';
  const parts = format_agent_reference_parts(
    { kind: "annotation", selectedText, comment: "检查\n  a\\b" },
    selectedText,
  );

  // 两个渲染入口都只裁剪标为 `value` 的片段，分隔符必须留在外面。
  const clipped = parts.map((part) => (part.value ? "…" : part.text)).join("");
  expect(clipped).toBe('@annotation("…", "…")');
  const marker = parts.map((part) => part.text).join("");
  expect(find_agent_reference_ranges(marker).map((range) => range.reference)).toEqual([
    { kind: "annotation", selectedText, comment: "检查 a\\b" },
  ]);
});
