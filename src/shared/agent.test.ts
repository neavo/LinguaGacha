import { describe, expect, it } from "vitest";

import {
  normalize_agent_assistant_message_parts,
  normalize_agent_message_input,
  normalize_agent_revision_request,
  normalize_agent_user_message_text,
} from "./agent";

describe("Agent assistant 消息协议", () => {
  it("删除纯空白并合并相邻同类，同时保留可见正文原值", () => {
    expect(
      normalize_agent_assistant_message_parts([
        { kind: "thinking", text: " \n " },
        { kind: "thinking", text: "检查" },
        { kind: "thinking", text: "\n完成" },
        { kind: "text", text: "\t" },
        { kind: "text", text: " 结论 " },
      ]),
    ).toEqual([
      { kind: "thinking", text: "检查\n完成" },
      { kind: "text", text: " 结论 " },
    ]);
    expect(
      normalize_agent_assistant_message_parts([
        { kind: "thinking", text: " \n " },
        { kind: "text", text: "\t" },
      ]),
    ).toBeNull();
  });
});

describe("Agent 用户消息协议", () => {
  it("拒绝非字符串和纯空白，只裁剪有效正文外缘", () => {
    expect(normalize_agent_user_message_text(null)).toBeNull();
    expect(normalize_agent_user_message_text(["正文"])).toBeNull();
    expect(normalize_agent_user_message_text(" \n ")).toBeNull();
    expect(normalize_agent_user_message_text(" \n 先  用 \n处理 \t")).toBe("先  用 \n处理");
  });

  it("消息只投影有效正文，包括纯图片和批注引用", () => {
    const text = '@image("uploads/shot.png") @annotation("旧回复")';
    expect(normalize_agent_message_input({ text: "  " + text + "  " })).toEqual({ text });
    expect(normalize_agent_message_input({ text: "  " })).toBeNull();
    expect(normalize_agent_message_input({ text: 1 })).toBeNull();
  });

  it("规范轮次修订的目标身份与替换消息", () => {
    expect(
      normalize_agent_revision_request({
        entryId: "assistant-1",
        message: { text: " 修订 " },
      }),
    ).toEqual({ entryId: "assistant-1", message: { text: "修订" } });
    expect(normalize_agent_revision_request({ entryId: "", message: { text: "修订" } })).toBeNull();
    expect(normalize_agent_revision_request({ entryId: "assistant-1" })).toBeNull();
  });
});
