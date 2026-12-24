import { expect, it } from "vitest";
import type { AgentEntry } from "@shared/agent";
import { format_preview_lines, latest_assistant_preview } from "./agent-round-preview";

it("预览折叠空行，跳过只有思考的末条消息并保留 Markdown 表格正文", () => {
  const entries: AgentEntry[] = [
    {
      kind: "assistant_message",
      id: "answer",
      createdAt: 1,
      status: "success",
      parts: [
        {
          kind: "text",
          text: "### 标题\n\n- **重点** [文档](https://example.com)\n|步骤|结果|\n|---|---|\n|导入|`ok`|",
        },
      ],
    },
    {
      kind: "assistant_message",
      id: "thinking",
      createdAt: 2,
      status: "running",
      parts: [{ kind: "thinking", text: "内部思考" }],
    },
  ];
  expect(format_preview_lines("\n第一行\n\n  第二行需求\n")).toBe("第一行 ↵ 第二行需求");
  expect(
    latest_assistant_preview(
      entries.map((e) => e.id),
      (id) => entries.find((e) => e.id === id),
    ),
  ).toEqual({
    id: "answer",
    text: "标题 ↵ 重点 文档 ↵ 步骤 结果 ↵ 导入 ok",
  });
});
