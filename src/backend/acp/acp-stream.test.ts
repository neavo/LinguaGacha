import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { AcpClient } from "./acp-client";
import { AcpStreams } from "./acp-stream";

it("重建的等价历史可以续聊，等长的历史修订必须重新发送", async () => {
  const client = vi.mockObject(AcpClient.prototype);
  Object.defineProperty(client, "process", { value: { close: vi.fn() } });
  client.new_session.mockResolvedValue({ sessionId: "s" });
  client.prompt.mockResolvedValue({ stopReason: "end_turn" });
  const open = vi.fn(async () => client);
  const streams = new AcpStreams(
    open,
    () => "test",
    (error) => {
      throw error;
    },
  );
  const model: Model<"acp"> = {
    api: "acp",
    provider: "test",
    id: "m",
    name: "m",
    baseUrl: "",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100,
    maxTokens: 10,
  };
  const messages: Message[] = [{ role: "user", content: "original", timestamp: 1 }];
  let systemPrompt = "first";
  let toolName = "tool";
  const run = (with_tools = true) =>
    streams
      .stream("DEFAULT", "chat")(
        model,
        normalizeContext({
          messages: structuredClone(messages),
          systemPrompt,
          tools: with_tools
            ? [{ name: toolName, description: "", parameters: { type: "object" } }]
            : [],
        }),
        { sessionId: "s" },
      )
      .result();
  try {
    const answer = await run();
    expect(answer.stopReason).toBe("stop");
    messages.push(answer, { role: "user", content: "next", timestamp: 2 });
    messages.push(await run());
    expect(client.prompt.mock.lastCall?.[1]).toEqual([{ type: "text", text: "next" }]);
    messages[0] = { role: "user", content: "edited", timestamp: 1 };
    await run();
    expect(open).toHaveBeenCalledTimes(1);
    expect(client.new_session).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.lastCall?.[1]).toContainEqual({ type: "text", text: "user\nedited" });
    const descriptor = client.new_session.mock.lastCall?.[0];
    systemPrompt = "second";
    await run();
    expect(open).toHaveBeenCalledTimes(1);
    expect(client.new_session.mock.lastCall).toEqual([
      descriptor,
      expect.any(AbortSignal),
      "second",
    ]);
    toolName = "different";
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith(true, expect.any(AbortSignal));
    await run(false);
    expect(open).toHaveBeenLastCalledWith(false, expect.any(AbortSignal));
    expect(client.new_session.mock.lastCall?.[0]).toEqual([]);
  } finally {
    await streams.dispose();
  }
  expect(client.process.close).toHaveBeenCalledTimes(2); // 只回收两次带工具对话创建的独占进程。
});
