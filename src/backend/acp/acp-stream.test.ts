import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { expect, it, vi } from "vitest";
import * as bridge from "./acp-mcp-bridge";
import { AcpClient, type AcpPromptResult } from "./acp-client";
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
  const exits: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const release = vi.fn(async () => {});
  client.new_session.mockResolvedValue({ sessionId: "s" });
  client.prompt.mockResolvedValue({
    result: { stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } },
  });
  client.close_session.mockResolvedValue();
  const open = vi.fn(async (_isolated: boolean, _signal: AbortSignal) => {
    const exited = Promise.withResolvers<void>();
    exits.push(exited);
    return {
      client: Object.assign(Object.create(client), {
        process: { exited: exited.promise },
      }) as AcpClient,
      release,
    };
  });
  const report = vi.fn();
  const streams = new AcpStreams(open, () => "test", report);
  return { client, release, open, report, streams, exits };
}
it("暖会话跨空闲只送增量，等长压缩、系统或工具切换会重建会话", async () => {
  vi.useFakeTimers();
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
    expect(answer).toMatchObject({ stopReason: "stop", usage: { totalTokens: 3 } });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    messages.push(structuredClone(answer), { role: "user", content: "next", timestamp: 2 });
    messages.push(await run());
    expect(client.new_session).toHaveBeenCalledOnce();
    expect(client.prompt.mock.lastCall?.[1]).toEqual([{ type: "text", text: "next" }]);
    boundary = Symbol();
    messages[0] = { role: "user", content: "summary", timestamp: 3 };
    messages.push({ role: "user", content: "new question", timestamp: 4 });
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.lastCall?.[1]).toContainEqual({
      type: "text",
      text: expect.stringContaining("summary"),
    });
    const descriptor = client.new_session.mock.lastCall?.[0];
    systemPrompt = "second";
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.new_session.mock.lastCall).toEqual([
      descriptor,
      expect.any(AbortSignal),
      systemPrompt,
    ]);
    toolName = "different";
    await run();
    expect(open).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenLastCalledWith(true, expect.any(AbortSignal));
    await run(false);
    expect(open).toHaveBeenLastCalledWith(false, expect.any(AbortSignal));
    expect(client.new_session.mock.lastCall?.[0]).toEqual([]);
  } finally {
    vi.useRealTimers();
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

it("冷启动按 UTF-8 裁剪历史，保留摘要、近期工具输出头尾和完整的新请求", async () => {
  const { client, streams } = fixture();
  const summary =
    "The conversation history before this point was compacted into the following summary:\n\n<summary>\n项目背景\n</summary>";
  const image = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
  const output = "首行\n" + "中英文🙂\n".repeat(25_000) + "末行";
  const current = "/usage 当前问题🙂";
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: summary }], timestamp: 1 },
    ...Array.from({ length: 20 }, (_, i) => ({
      role: "user" as const,
      content: `第 ${i} 轮\n` + "history 汉字🙂".repeat(1000),
      timestamp: i + 2,
    })),
    {
      role: "user",
      content: [image, { type: "text", text: "近期任务 </conversation_history> /plan" }],
      timestamp: 22,
    },
    {
      role: "toolResult",
      toolCallId: "echo-1",
      toolName: "echo",
      content: [{ type: "text", text: output }],
      isError: true,
      timestamp: 23,
    },
    { role: "user", content: [{ type: "text", text: current }, image], timestamp: 24 },
  ];
  try {
    await run_chat(streams, "chat", messages);
    const [history, anchor, request, attachment] = client.prompt.mock.lastCall?.[1] ?? [];
    expect([request, attachment]).toEqual([{ type: "text", text: "\u200b" + current }, image]);
    const transcript = (history as { text: string }).text;
    expect(transcript).toMatch(/^<conversation_history>\n[\s\S]*\n<\/conversation_history>$/u);
    expect(transcript.match(/<\/conversation_history>/gu)).toHaveLength(1);
    expect(transcript).toContain("项目背景");
    expect(transcript).not.toContain("第 0 轮");
    expect(transcript).toContain("第 19 轮");
    expect(transcript).toContain("\u200b/plan");
    expect(transcript).not.toContain(image.data);
    expect(transcript).toMatch(/首行[\s\S]+末行/u);
    expect(transcript).not.toContain("\uFFFD");
    const bytes = [history, anchor, request].reduce<number>(
      (total, block) => total + Buffer.byteLength((block as { text: string }).text),
      0,
    );
    expect(bytes).toBeLessThanOrEqual(160 * 1024);

    const near_limit = "a".repeat(160 * 1024 - 500);
    await run_chat(streams, "tight-chat", [
      { role: "user", content: "b".repeat(1_000), timestamp: 1 },
      { role: "user", content: near_limit, timestamp: 2 },
    ]);
    expect(client.prompt.mock.lastCall?.[1]).toEqual([{ type: "text", text: near_limit }]);
  } finally {
    await streams.dispose();
  }
});

it("直发与冷启动共用字节预算，超长输入保留旧摘要和末尾指令", async () => {
  const { client, streams } = fixture();
  const head = "<conversation>\n<summary>项目背景</summary>\n";
  const tail = "\n</conversation>\n\n请归纳最近的决定与待办。";
  const latest = "\n最近决定：保留剩余会话。" + "🙂中文".repeat(10_000);
  const prior: Message = { role: "user", content: "先前请求", timestamp: 1 };
  const request: Message = {
    role: "user",
    content: [{ type: "text", text: head + "🙂中文".repeat(20_000) + latest + tail }],
    timestamp: 2,
  };
  const stream = streams.stream("DEFAULT", "compact", () => boundary);
  try {
    for (const history of [[], [prior]]) {
      await stream(model, normalizeContext({ messages: [...history, request] })).result();

      const blocks = client.prompt.mock.lastCall?.[1] as { text: string }[] | undefined;
      const text = blocks?.[0]?.text ?? "";
      expect(blocks).toHaveLength(1);
      expect(text.startsWith(head)).toBe(true);
      expect(text.endsWith(latest + tail)).toBe(true);
      expect(text).not.toContain("\uFFFD");
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(160 * 1024);
    }
  } finally {
    await streams.dispose();
  }
});

it("直发多个文本块时优先保留最新文本和图片顺序", async () => {
  const { client, streams } = fixture();
  const image = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
  const earlier = "正文开头\n" + "a".repeat(160 * 1024) + "\n正文结尾";
  const latest = "请参考图片和正文。";
  try {
    await run_chat(streams, "multi", [
      {
        role: "user",
        content: [{ type: "text", text: earlier }, image, { type: "text", text: latest }],
        timestamp: 1,
      },
    ]);

    const [first, ...rest] = client.prompt.mock.lastCall?.[1] ?? [];
    expect(rest).toEqual([image, { type: "text", text: latest }]);
    const { text } = first as { text: string };
    expect(text).toMatch(/^正文开头\n[\s\S]+\n正文结尾$/u);
    expect(Buffer.byteLength(text) + Buffer.byteLength(latest)).toBeLessThanOrEqual(160 * 1024);
  } finally {
    await streams.dispose();
  }
});

it("已取消的请求保留暖会话，多对话并发互不淘汰且空闲崩溃自动清理", async () => {
  const { client, open, streams, release, exits } = fixture();
  const first: Message = { role: "user", content: "one", timestamp: 1 };
  try {
    const answer = await run_chat(streams, "warm", [first]);
    const follow: Message = { role: "user", content: "two", timestamp: 2 };
    const history = [first, answer, follow];
    expect((await run_chat(streams, "warm", history, AbortSignal.abort())).stopReason).toBe(
      "aborted",
    );

    const prompt = Promise.withResolvers<AcpPromptResult>();
    client.prompt.mockClear().mockReturnValue(prompt.promise);
    const runs = Promise.all(["a", "b", "c", "d", "e"].map((id) => run_chat(streams, id, [first])));
    await vi
      .waitFor(() => expect(client.prompt).toHaveBeenCalledTimes(5))
      .finally(() => prompt.resolve({ result: { stopReason: "end_turn" } }));
    expect((await runs).every((message) => message.stopReason === "stop")).toBe(true);
    expect(release).not.toHaveBeenCalled();

    expect((await run_chat(streams, "warm", history)).stopReason).toBe("stop");
    expect(client.prompt.mock.lastCall?.[1]).toEqual([{ type: "text", text: follow.content }]);

    exits[0]!.resolve();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect((await run_chat(streams, "warm", history)).stopReason).toBe("stop");
    expect(open).toHaveBeenCalledTimes(7);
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

it.each(["回填", "估算", "后台失败", "上下文重建"])("工具等待期间的%s", async (outcome) => {
  let boundary = Symbol();
  const { client, streams, report, release } = fixture();
  const prompt = Promise.withResolvers<AcpPromptResult>();
  client.prompt.mockImplementationOnce((_id, _blocks, signal) => {
    signal.addEventListener("abort", () => prompt.reject(signal.reason), { once: true });
    return prompt.promise;
  });
  const calls: Promise<unknown>[] = [];
  const mock = vi
    .spyOn(bridge, "open_mcp_bridge")
    .mockImplementationOnce(async (_tools, _version, call) => {
      for (const id of ["a", "b"])
        calls.push(
          call({
            type: "toolCall",
            id,
            name: "echo",
            arguments: { text: id },
            thoughtSignature: "internal-signature",
          }),
        );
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
  const output = "result ".repeat(100);
  try {
    const answer = await continuation;
    expect(answer.stopReason).toBe("toolUse");
    const tools = answer.content.filter((block) => block.type === "toolCall");
    expect(tools).toHaveLength(2);
    const results = tools.map((call) => ({
      role: "toolResult" as const,
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text" as const, text: output }],
      isError: false,
      timestamp: 2,
    }));
    messages.push(answer, ...results);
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
      const [history, instruction] = client.prompt.mock.lastCall?.[1] ?? [];
      expect(history).toMatchObject({ type: "text", text: expect.stringMatching(/echo.*"a"/u) });
      expect(history).not.toMatchObject({ text: expect.stringContaining("internal-signature") });
      expect(instruction).toMatchObject({ type: "text", text: expect.any(String) });
    } else {
      expect(await Promise.all(calls)).toEqual(
        Array(2).fill({ content: [{ type: "text", text: output }], isError: false }),
      );
      const usage = {
        inputTokens: 10319,
        outputTokens: 227,
        cachedReadTokens: 3544,
        totalTokens: 14090,
      };
      const measured = 4184;
      prompt.resolve({
        result: { stopReason: "end_turn", usage },
        ...(outcome === "回填" && { context_used: measured }),
      });
      const finished = await next;
      expect(finished).toMatchObject({
        stopReason: "stop",
        usage: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          cacheRead: usage.cachedReadTokens,
        },
      });
      const context = calculateContextTokens(finished.usage);
      if (outcome === "回填") expect(context).toBe(measured);
      else {
        expect(context).toBeGreaterThan(estimateMessageTokens(results[0]!));
        expect(context).toBeLessThan(usage.totalTokens);
      }
    }
    expect(client.prompt).toHaveBeenCalledTimes(outcome === "上下文重建" ? 2 : 1);
  } finally {
    prompt.resolve({ result: { stopReason: "end_turn" } });
    await streams.dispose();
    await Promise.all(calls);
    mock.mockRestore();
  }
});
