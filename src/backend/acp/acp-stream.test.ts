import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import * as bridge from "./acp-mcp-bridge";
import { AcpClient } from "./acp-client";
import { AcpStreams } from "./acp-stream";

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
function fixture() {
  const client = vi.mockObject(AcpClient.prototype);
  const release = vi.fn(async () => {});
  client.new_session.mockResolvedValue({ sessionId: "s" });
  client.prompt.mockResolvedValue({ stopReason: "end_turn" });
  client.close_session.mockResolvedValue();
  const open = vi.fn(async (_isolated: boolean, _signal: AbortSignal) => ({ client, release }));
  const report = vi.fn();
  const streams = new AcpStreams(open, () => "test", report);
  return { client, release, open, report, streams };
}
it("同一分支只送增量，等长压缩、系统或工具切换会重建会话", async () => {
  const { client, open, streams, release } = fixture();
  let boundary = Symbol();
  const messages: Message[] = [{ role: "user", content: "first", timestamp: 1 }];
  let systemPrompt = "first";
  let toolName = "tool";
  const run = (with_tools = true) =>
    streams
      .stream("DEFAULT", "chat", () => boundary)(
        model,
        normalizeContext({
          messages,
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
    messages.push(structuredClone(answer), { role: "user", content: "next", timestamp: 2 });
    messages.push(await run());
    expect(client.prompt.mock.lastCall?.[1]).toEqual([{ type: "text", text: "next" }]);
    boundary = Symbol();
    messages[0] = { role: "user", content: "summary", timestamp: 3 };
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.new_session).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.lastCall?.[1]).toContainEqual({
      type: "text",
      text: "user\nsummary",
    });
    const descriptor = client.new_session.mock.lastCall?.[0];
    systemPrompt = "second";
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.new_session.mock.lastCall).toEqual([
      descriptor,
      expect.any(AbortSignal),
      "second",
    ]);
    toolName = "different";
    await run();
    expect(open).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenLastCalledWith(true, expect.any(AbortSignal));
    await run(false);
    expect(open).toHaveBeenLastCalledWith(false, expect.any(AbortSignal));
    expect(client.new_session.mock.lastCall?.[0]).toEqual([]);
  } finally {
    await streams.dispose();
  }
  expect(release).toHaveBeenCalledTimes(open.mock.calls.length);
});

const boundary = Symbol();
const tool = { name: "echo", description: "", parameters: { type: "object" as const } };
function run_chat(streams: AcpStreams, chat: string, messages: Message[], signal?: AbortSignal) {
  return streams
    .stream("DEFAULT", chat, () => boundary)(model, normalizeContext({ messages, tools: [tool] }), {
      sessionId: chat,
      ...(signal && { signal }),
    })
    .result();
}

it("取消的请求保留暖会话，并发淘汰后暖槽仍有上限", async () => {
  const { client, streams, open } = fixture();
  const first: Message = { role: "user", content: "one", timestamp: 1 };
  try {
    const answers = await Promise.all(
      ["a", "b", "c", "d"].map((id) => run_chat(streams, id, [first])),
    );
    expect(open).toHaveBeenCalledTimes(4);
    expect((await run_chat(streams, "a", [first], AbortSignal.abort())).stopReason).toBe("aborted");
    const follow = { role: "user" as const, content: "two", timestamp: 2 };
    await run_chat(streams, "a", [first, answers[0]!, follow]);
    expect(open).toHaveBeenCalledTimes(4);
    const prompts: ReturnType<typeof Promise.withResolvers<Record<string, string>>>[] = [];
    client.prompt.mockImplementation(async () => {
      const result = Promise.withResolvers<Record<string, string>>();
      prompts.push(result);
      return result.promise;
    });
    const runs = Promise.all(["e", "f", "g", "h", "i"].map((id) => run_chat(streams, id, [first])));
    await vi.waitFor(() => expect(prompts.length).toBe(4));
    for (const prompt of prompts) prompt.resolve({ stopReason: "end_turn" });
    const results = await runs;
    expect(
      results.filter((message) => message.errorMessage?.includes("slots are busy")),
    ).toHaveLength(1);
    expect(open).toHaveBeenCalledTimes(8);
  } finally {
    await streams.dispose();
  }
});

it("共享会话关闭失败仍结束临时流并报告错误", async () => {
  const { client, streams, report } = fixture();
  const failure = new Error("close failed");
  client.close_session.mockRejectedValueOnce(failure);
  const result = await streams
    .stream(
      "DEFAULT",
      "chat",
      () => boundary,
    )(model, normalizeContext({ messages: [] }))
    .result();
  expect(result.stopReason).toBe("stop");
  expect(report).toHaveBeenCalledWith(failure);
  await streams.dispose();
});

it.each(["回填", "后台失败", "上下文重建"])("工具等待期间的%s", async (outcome) => {
  let boundary = Symbol();
  const { client, streams, report, release } = fixture();
  const prompt = Promise.withResolvers<Record<string, string>>();
  client.prompt.mockImplementationOnce((_id, _blocks, signal) => {
    signal.addEventListener("abort", () => prompt.reject(signal.reason), { once: true });
    return prompt.promise;
  });
  const calls: Promise<unknown>[] = [];
  const mock = vi
    .spyOn(bridge, "open_mcp_bridge")
    .mockImplementationOnce(async (_tools, _version, call) => {
      for (const id of ["a", "b"])
        calls.push(call({ type: "toolCall", id, name: "echo", arguments: {} }));
      return {
        descriptor: { type: "http", name: "echo", url: "http://localhost", headers: [] },
        close: async () => {},
      };
    });
  const messages: Message[] = [{ role: "user", content: "go", timestamp: 1 }];
  const run = () =>
    streams
      .stream("DEFAULT", "chat", () => boundary)(
        model,
        normalizeContext({ messages, tools: [tool] }),
        { sessionId: "chat" },
      )
      .result();
  const continuation = run();
  try {
    const answer = await continuation;
    expect(answer.stopReason).toBe("toolUse");
    const tools = answer.content.filter((block) => block.type === "toolCall");
    expect(tools).toHaveLength(2);
    messages.push(
      answer,
      ...tools.map((call) => ({
        role: "toolResult" as const,
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text" as const, text: "ok" }],
        isError: false,
        timestamp: 2,
      })),
    );
    const failure = new Error("provider disconnected during tools");
    if (outcome === "后台失败") {
      prompt.reject(failure);
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    }
    if (outcome === "上下文重建") boundary = Symbol();
    const next = run();
    if (outcome === "后台失败") {
      expect((await next).errorMessage).toBe(failure.message);
      expect(report).toHaveBeenCalledWith(failure);
    } else if (outcome === "上下文重建") {
      expect((await next).stopReason).toBe("stop");
      expect(await Promise.all(calls)).toEqual(
        Array(2).fill(expect.objectContaining({ isError: true })),
      );
    } else {
      expect(await Promise.all(calls)).toEqual(
        Array(2).fill({ content: [{ type: "text", text: "ok" }], isError: false }),
      );
      prompt.resolve({ stopReason: "end_turn" });
      expect((await next).stopReason).toBe("stop");
    }
    expect(client.prompt).toHaveBeenCalledTimes(outcome === "上下文重建" ? 2 : 1);
  } finally {
    prompt.resolve({ stopReason: "end_turn" });
    await streams.dispose();
    await Promise.all(calls);
    mock.mockRestore();
  }
});
