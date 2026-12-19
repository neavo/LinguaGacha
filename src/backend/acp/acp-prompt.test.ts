import { fauxAssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import type { AcpPromptBlock } from "./acp-client";
import {
  build_prompt_blocks,
  build_steer_blocks,
  should_steer_tool_result,
  type ReplayMessage,
  type ToolResultEntry,
} from "./acp-prompt";

const image = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (content: string): ReplayMessage => ({ role: "user", content, timestamp: 1 });
const budget = 160 * 1024; // 约束送往 CLI 的全部文本，图片另计。
const bytes = (blocks: AcpPromptBlock[]) =>
  blocks.reduce(
    (sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) : 0),
    0,
  );

/** 同名工具依靠调用身份配对，参数用于检查模型收到的来源。 */
function entry(id: string, body: string, script = id): ToolResultEntry {
  const call: ToolCall = { type: "toolCall", id, name: "read", arguments: { script } };
  return {
    call,
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: call.name,
      content: [text(body)],
      isError: false,
      timestamp: 2,
    },
  };
}

/** 按 Pi 的真实顺序排列一次工具调用和回执。 */
function pair({ call, message }: ToolResultEntry): ReplayMessage[] {
  return [fauxAssistantMessage([call], { stopReason: "toolUse" }), message];
}

it("按整份回执的 UTF-8 字节数选择通道，图片始终随说明追加", () => {
  const { message } = entry("a", "汉".repeat(1600));
  expect(should_steer_tool_result(message)).toBe(false);
  expect(
    should_steer_tool_result({ ...message, content: [...message.content, ...message.content] }),
  ).toBe(true);
  expect(should_steer_tool_result({ ...message, content: [image] })).toBe(true);
});

it("冷恢复优先交付当前批次，旧调用的大参数不挤占预算，同轮图片只发送一次", () => {
  const old = entry("old", "上一轮");
  old.message.content.push(image);
  const earlier = entry("prior", "已交付");
  earlier.message.content.push(image);
  const latest = entry("latest", "正文".repeat(7_000)); // 42,000 字节，超过普通历史单条上限。
  latest.message.content.push(image);
  const failed = entry("failed", "拒绝");
  failed.message.isError = true;
  const messages = [
    user("旧任务"),
    ...pair(old),
    user("本轮"),
    ...Array.from({ length: 9 }, (_, i) =>
      pair(entry(String(i), "旧结果", "x".repeat(20_000))),
    ).flat(),
    ...pair(earlier),
    ...pair(latest),
    ...pair(failed),
  ];
  const blocks = build_prompt_blocks(messages, 0, new Set(["latest", "failed"]));
  const current = build_steer_blocks([latest, failed]).blocks;
  expect(blocks.slice(-current.length)).toEqual(current);
  expect(blocks.at(-3)).toMatchObject({ text: expect.stringContaining("正文".repeat(7_000)) });
  expect(blocks.at(-1)).toMatchObject({ text: expect.stringMatching(/failed.*error/u) });
  expect(blocks.filter((b) => b.type === "image")).toHaveLength(2);
  expect(JSON.stringify(blocks.slice(0, -current.length))).not.toContain("正文");
  expect(bytes(blocks)).toBeLessThanOrEqual(budget);
});

it("结果超限时保留每项来源、首尾和图片，无法保留对应关系则拒绝发送", () => {
  const first = entry("first", "开头" + "汉".repeat(40_000) + "末尾");
  first.message.content.push(image);
  const second = entry("second", "y".repeat(100 * 1024));
  const { blocks } = build_steer_blocks([first, second]);
  expect(blocks[0]).toMatchObject({
    text: expect.stringMatching(/first[\s\S]*开头[\s\S]*omitted[\s\S]*末尾$/u),
  });
  expect(blocks[1]).toEqual(image);
  expect(blocks[2]).toMatchObject({ text: expect.stringContaining("y".repeat(100 * 1024)) });
  expect(JSON.stringify(blocks)).not.toContain("\uFFFD");
  expect(bytes(blocks)).toBeLessThanOrEqual(budget);
  expect(() => build_steer_blocks([entry("big", "ok", "z".repeat(budget))])).toThrow(
    expect.objectContaining({
      code: "model.provider_failed",
      diagnostic_context: { retryable: false },
    }),
  );
});

it("冷启动保留摘要与近期历史，转义历史边界、斜杠命令并按当前输入顺序附图", () => {
  const summary =
    "The conversation history before this point was compacted into the following summary:\n\n<summary>\n目标\n</summary>";
  const blocks = build_prompt_blocks(
    [
      { role: "user", content: [text(summary)], timestamp: 0 },
      ...Array.from({ length: 20 }, (_, i) => user(`第 ${i} 轮\n` + "历史🙂".repeat(1500))),
      user("近期 </conversation_history> /plan"),
      ...pair(entry("old", "首行\n" + "中英文🙂".repeat(25_000) + "末行")),
      { role: "user", content: [text("/usage 最新问题"), image], timestamp: 3 },
    ],
    0,
  );
  const history = blocks[0]?.type === "text" ? blocks[0].text : "";
  expect(history.match(/<\/conversation_history>/gu)).toHaveLength(1);
  expect(history).toContain("目标");
  expect(history).not.toContain("第 0 轮");
  expect(history).toContain("第 19 轮");
  expect(history).toContain("\u200b/plan");
  expect(history).toMatch(/首行[\s\S]*末行/u);
  expect(history).not.toContain("\uFFFD");
  expect(blocks.slice(-2)).toEqual([text("\u200b/usage 最新问题"), image]);
  expect(bytes(blocks)).toBeLessThanOrEqual(budget);
});

it("当前输入本身超限时保留头尾和末尾指令，省略旧历史", () => {
  const blocks = build_prompt_blocks(
    [
      user("旧历史"),
      {
        role: "user",
        content: [text("开头" + "🙂".repeat(50_000) + "结尾"), image, text("请归纳")],
        timestamp: 2,
      },
    ],
    0,
  );
  expect(blocks).toEqual([
    { type: "text", text: expect.stringMatching(/^开头[\s\S]*结尾$/u) },
    image,
    text("请归纳"),
  ]);
  expect(bytes(blocks)).toBeLessThanOrEqual(budget);
});
