import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { expect, it, onTestFinished, vi } from "vitest";

import { create_provider_error } from "../network/provider-error";
import { AcpClient, type AcpPromptResult } from "./acp-client";
import * as bridge from "./acp-mcp-bridge";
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
const boundary = Symbol();
const echo_tool = { name: "echo", description: "", parameters: { type: "object" as const } };

function create_fixture() {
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

function run_chat(streams: AcpStreams, chat: string, messages: Message[], signal?: AbortSignal) {
  return streams
    .stream("DEFAULT", chat, () => boundary)(
      model,
      normalizeContext({ messages, tools: [echo_tool] }),
      { sessionId: chat, ...(signal && { signal }) },
    )
    .result();
}

it("暖会话跨空闲只送增量，压缩/系统/工具变化重建；取消保留暖会话、多对话互不淘汰、崩溃清理且错误规范", async () => {
  vi.useFakeTimers();
  const { client, open, streams, release, report, exits } = create_fixture();
  let cur_boundary = Symbol();
  const messages: Message[] = [{ role: "user", content: "first", timestamp: 1 }];
  let systemPrompt = "first";
  let toolName = "tool";
  const run = (with_tools = true) =>
    streams
      .stream("DEFAULT", "chat", () => cur_boundary)(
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

    // 边界变化（压缩）、系统提示词变更、工具变更与无工具回落均按预期重建
    cur_boundary = Symbol();
    messages[0] = { role: "user", content: "summary", timestamp: 3 };
    messages.push({ role: "user", content: "new q", timestamp: 4 });
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.lastCall?.[1]).toContainEqual({
      type: "text",
      text: expect.stringContaining("summary"),
    });
    const desc = client.new_session.mock.lastCall?.[0];
    systemPrompt = "second";
    await run();
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.new_session.mock.lastCall).toEqual([desc, expect.any(AbortSignal), "second"]);
    toolName = "different";
    await run();
    expect(open).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenLastCalledWith(true, expect.any(AbortSignal));
    await run(false);
    expect(open).toHaveBeenLastCalledWith(false, expect.any(AbortSignal));
    expect(client.new_session.mock.lastCall?.[0]).toEqual([]);

    // 取消保留暖会话、多并发对话互不淘汰、进程崩溃自动清理
    vi.useRealTimers();
    const m1: Message = { role: "user", content: "one", timestamp: 1 };
    const w_ans = await run_chat(streams, "warm", [m1]);
    const history = [m1, w_ans, { role: "user" as const, content: "two", timestamp: 2 }];
    expect((await run_chat(streams, "warm", history, AbortSignal.abort())).stopReason).toBe(
      "aborted",
    );

    const prompt_gate = Promise.withResolvers<AcpPromptResult>();
    client.prompt.mockClear().mockReturnValue(prompt_gate.promise);
    const runs = Promise.all(["a", "b", "c", "d", "e"].map((id) => run_chat(streams, id, [m1])));
    await vi
      .waitFor(() => expect(client.prompt).toHaveBeenCalledTimes(5))
      .finally(() => prompt_gate.resolve({ result: { stopReason: "end_turn" } }));
    expect((await runs).every((m) => m.stopReason === "stop")).toBe(true);

    expect((await run_chat(streams, "warm", history)).stopReason).toBe("stop");
    expect(client.prompt.mock.lastCall?.[1]).toEqual([{ type: "text", text: "two" }]);
    const release_before = release.mock.calls.length;
    exits[4]!.resolve(); // 4 个先前的 open 后，第 5 个属于 warm
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(release_before + 1));

    const close_err = new Error("close failed");
    client.close_session.mockRejectedValueOnce(close_err);
    await streams
      .stream(
        "DEFAULT",
        "tmp",
        () => boundary,
      )(model, normalizeContext({ messages: [] }))
      .result();
    expect(report).toHaveBeenCalledWith(close_err);

    client.prompt.mockRejectedValueOnce(
      create_provider_error("Quota exceeded.", 429, { retryable: true }),
    );
    const err_reply = await run_chat(streams, "retry-429", [m1]);
    expect(err_reply.stopReason).toBe("error");
    expect(isRetryableAssistantError(err_reply)).toBe(true);
  } finally {
    vi.useRealTimers();
    await streams.dispose();
  }
  expect(release).toHaveBeenCalledTimes(open.mock.calls.length);
});

it("冷启动、直发与多文本块共用 UTF-8 字节预算，保留摘要/工具头尾/最新文本和图片顺序", async () => {
  const { client, streams } = create_fixture();
  const image = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
  try {
    const summary =
      "The conversation history before this point was compacted into the following summary:\n\n<summary>\n项目背景\n</summary>";
    const output = "首行\n" + "中英文🙂\n".repeat(25_000) + "末行";
    const current = "/usage 当前问题🙂";
    await run_chat(streams, "chat", [
      { role: "user", content: [{ type: "text", text: summary }], timestamp: 1 },
      ...Array.from({ length: 20 }, (_, i) => ({
        role: "user" as const,
        content: `第 ${i} 轮\n` + "history 汉字🙂".repeat(1000),
        timestamp: i + 2,
      })),
      {
        role: "user",
        content: [image, { type: "text", text: "近期 </conversation_history> /plan" }],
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
    ]);
    const [history, anchor, req, att] = client.prompt.mock.lastCall?.[1] ?? [];
    expect([req, att]).toEqual([{ type: "text", text: "\u200b" + current }, image]);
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
    expect(
      [history, anchor, req].reduce(
        (s, b) => s + Buffer.byteLength((b as { text: string }).text),
        0,
      ),
    ).toBeLessThanOrEqual(160 * 1024);

    // 直发与冷启动超长输入保留头摘要与尾指令
    const head = "<conversation>\n<summary>项目背景</summary>\n";
    const tail = "\n</conversation>\n\n请归纳。";
    const latest = "\n最近决定：" + "🙂中文".repeat(10_000);
    const long_msg: Message = {
      role: "user",
      content: [{ type: "text", text: head + "🙂中文".repeat(20_000) + latest + tail }],
      timestamp: 2,
    };
    const stream = streams.stream("DEFAULT", "compact", () => boundary);
    for (const hist of [[], [{ role: "user" as const, content: "先前", timestamp: 1 }]]) {
      await stream(model, normalizeContext({ messages: [...hist, long_msg] })).result();
      const blocks = client.prompt.mock.lastCall?.[1] as readonly { text: string }[];
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.text.startsWith(head) && blocks[0]!.text.endsWith(latest + tail)).toBe(
        true,
      );
      expect(blocks[0]!.text).not.toContain("\uFFFD");
      expect(Buffer.byteLength(blocks[0]!.text)).toBeLessThanOrEqual(160 * 1024);
    }

    // 多文本块优先保留最新文本与图片顺序
    const earlier = "正文开头\n" + "a".repeat(160 * 1024) + "\n正文结尾";
    const tail_text = "请参考图片和正文。";
    await run_chat(streams, "multi", [
      {
        role: "user",
        content: [{ type: "text", text: earlier }, image, { type: "text", text: tail_text }],
        timestamp: 1,
      },
    ]);
    const [first, ...rest] = client.prompt.mock.lastCall?.[1] ?? [];
    expect(rest).toEqual([image, { type: "text", text: tail_text }]);
    expect((first as { text: string }).text).toMatch(/^正文开头\n[\s\S]+\n正文结尾$/u);
    expect(
      Buffer.byteLength((first as { text: string }).text) + Buffer.byteLength(tail_text),
    ).toBeLessThanOrEqual(160 * 1024);
  } finally {
    await streams.dispose();
  }
});

it.each(["回填", "估算", "后台失败", "上下文重建"])("工具等待期间的%s", async (outcome) => {
  let cur_boundary = Symbol();
  const { client, streams, report, release } = create_fixture();
  const prompt = Promise.withResolvers<AcpPromptResult>();
  client.prompt.mockImplementationOnce((_id, _blocks, signal) => {
    signal.addEventListener("abort", () => prompt.reject(signal.reason), { once: true });
    return prompt.promise;
  });
  const calls: Promise<unknown>[] = [];
  const mock = vi
    .spyOn(bridge, "open_mcp_bridge")
    .mockImplementationOnce(async (_tools, _ver, call) => {
      for (const id of ["a", "b"]) {
        calls.push(
          call({
            type: "toolCall",
            id,
            name: "echo",
            arguments: { text: id },
            thoughtSignature: "internal-sig",
          }),
        );
      }
      return {
        descriptor: { type: "http", name: "echo", url: "http://localhost", headers: [] },
        close: async () => {},
      };
    });
  const messages: Message[] = [{ role: "user", content: "go", timestamp: 1 }];
  const run = () =>
    streams
      .stream("DEFAULT", "chat", () => cur_boundary)(
        model,
        normalizeContext({ messages, tools: [echo_tool] }),
        { sessionId: "chat" },
      )
      .result();
  const output = "result ".repeat(100);
  try {
    const answer = await run();
    expect(answer.stopReason).toBe("toolUse");
    const results = answer.content
      .filter((b) => b.type === "toolCall")
      .map((c) => ({
        role: "toolResult" as const,
        toolCallId: c.id,
        toolName: c.name,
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
    if (outcome === "上下文重建") cur_boundary = Symbol();

    const next = run();
    if (outcome === "后台失败") {
      expect((await next).errorMessage).toBe(failure.message);
      expect(report).toHaveBeenCalledWith(failure);
    } else if (outcome === "上下文重建") {
      expect((await next).stopReason).toBe("stop");
      expect(await Promise.all(calls)).toEqual(
        Array(2).fill(expect.objectContaining({ isError: true })),
      );
      const [history] = client.prompt.mock.lastCall?.[1] ?? [];
      expect(history).toMatchObject({
        type: "text",
        text: expect.stringMatching(/\[Tool result: echo.*"a"/u),
      });
      expect(history).not.toMatchObject({ text: expect.stringContaining("internal-sig") });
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
      prompt.resolve({
        result: { stopReason: "end_turn", usage },
        ...(outcome === "回填" && { context_used: 4184 }),
      });
      const finished = await next;
      expect(finished).toMatchObject({
        stopReason: "stop",
        usage: { input: 10319, output: 227, cacheRead: 3544 },
      });
      const ctx = calculateContextTokens(finished.usage);
      if (outcome === "回填") expect(ctx).toBe(4184);
      else expect(ctx).toBeGreaterThan(estimateMessageTokens(results[0]!));
    }
    expect(client.prompt).toHaveBeenCalledTimes(outcome === "上下文重建" ? 2 : 1);
  } finally {
    prompt.resolve({ result: { stopReason: "end_turn" } });
    await streams.dispose();
    await Promise.all(calls);
    mock.mockRestore();
  }
});

/** 用真实的 Pi 消息序列驱动工具回填，手动控制原请求何时结束。 */
async function setup_handoff() {
  vi.useFakeTimers();
  const { client, streams, open } = create_fixture();
  const prompt = Promise.withResolvers<AcpPromptResult>();
  let update!: Parameters<AcpClient["prompt"]>[3];
  client.prompt.mockImplementationOnce((_id, _blocks, signal, emit) => {
    update = emit;
    signal.addEventListener("abort", () => prompt.reject(signal.reason), { once: true });
    return prompt.promise;
  });
  const bridge_mock = vi.spyOn(bridge, "open_mcp_bridge").mockResolvedValue({
    descriptor: { type: "http", name: "echo", url: "http://localhost", headers: [] },
    close: async () => {},
  });
  onTestFinished(async () => {
    vi.useRealTimers();
    bridge_mock.mockRestore();
    await streams.dispose();
  });
  const messages: Message[] = [
    // 上一轮的图片只回放文字占位符。
    {
      role: "toolResult",
      toolCallId: "old",
      toolName: "echo",
      content: [image_result],
      isError: false,
      timestamp: 0,
    },
    { role: "user", content: "go", timestamp: 1 },
  ];
  let turn = run_chat(streams, "chat", messages);
  await vi.advanceTimersByTimeAsync(0);
  const call = bridge_mock.mock.calls[0]![2];

  /** 先让 Pi 收到调用，再按需推进时钟，模拟工具执行期间的超时。 */
  async function step(
    id: string,
    content: Extract<Message, { role: "toolResult" }>["content"],
    before_result?: () => void,
  ) {
    const reply = call({ type: "toolCall", id, name: "echo", arguments: { id } });
    await vi.advanceTimersByTimeAsync(50);
    const answer = await turn;
    expect(answer).toMatchObject({ stopReason: "toolUse", content: [{ id }] });
    if (before_result) {
      before_result();
      await vi.advanceTimersByTimeAsync(0);
    }
    messages.push(answer, {
      role: "toolResult",
      toolCallId: id,
      toolName: "echo",
      content,
      isError: false,
      timestamp: messages.length,
    });
    turn = run_chat(streams, "chat", messages);
    return reply;
  }
  return { client, open, prompt, update, call, step, finish: () => turn };
}

/** 模拟 Pi 在 MCP 等待期限之后才回填。 */
const timeout_tool = () => vi.advanceTimersByTime(150_000);
const image_result = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
const large_text = "术".repeat(6000); // UTF-8 超过旧回放上限，字符数仍低于直返上限。

it.each(["正常回填", "后续工具超时"])(
  "大结果与后续工具只投递一次并累计两次请求用量 · %s",
  async (mode) => {
    const { client, open, prompt, update, step, finish } = await setup_handoff();
    client.prompt.mockImplementationOnce(async (_id, _blocks, _signal, emit) => {
      emit({ type: "text", text: "done" });
      return {
        result: {
          stopReason: "stop",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 150 },
        },
        context_used: 120,
      };
    });
    const small = [{ type: "text" as const, text: "small" }];
    expect(await step("a", small)).toEqual({ content: small, isError: false });
    const part = "汉".repeat(1600);
    await step("b", [
      { type: "text", text: part },
      { type: "text", text: part },
    ]);
    await step("c", [{ type: "text", text: large_text }]);
    await step("d", small, mode === "后续工具超时" ? timeout_tool : undefined);
    update({ type: "thinking", text: "waiting" });
    prompt.resolve({
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 4 },
      },
    });
    expect(await finish()).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "done" }],
      usage: { input: 110, output: 25, cacheRead: 4, totalTokens: 120 },
    });
    expect(open).toHaveBeenCalledOnce();
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.lastCall?.[1]).toEqual([
      { type: "text", text: `[Tool result: echo({"id":"b"})]\n${part}\n${part}` },
      { type: "text", text: `[Tool result: echo({"id":"c"})]\n${large_text}` },
      { type: "text", text: '[Tool result: echo({"id":"d"})]\nsmall' },
    ]);
  },
);

it("图片随工具说明转交同一会话", async () => {
  const { open, client, prompt, step, finish } = await setup_handoff();
  const reply = await step("image", [{ type: "text", text: "preview" }, image_result]);
  expect(reply).toMatchObject({
    content: [{ type: "text", text: expect.stringContaining("TOOL_PENDING") }],
    isError: false,
  });
  prompt.resolve({ result: { stopReason: "end_turn" } });
  expect((await finish()).stopReason).toBe("stop");
  expect(open).toHaveBeenCalledOnce();
  expect(client.prompt.mock.lastCall?.[1]).toEqual([
    { type: "text", text: expect.stringContaining("preview") },
    image_result,
  ]);
});

it.each(["原请求失败", "回复后再调工具", "长工具收束失败", "工具执行中断线"])(
  "冷回放保留完整正文与图片 · %s",
  async (mode) => {
    const { open, client, prompt, update, call, step, finish } = await setup_handoff();
    await step("preview", [image_result]);
    const disconnect = () => prompt.reject(new Error("disconnected"));
    const before_result =
      mode === "长工具收束失败" ? timeout_tool : mode === "工具执行中断线" ? disconnect : undefined;
    await step("read", [{ type: "text", text: large_text }], before_result);
    if (mode === "回复后再调工具") {
      update({ type: "text", text: "waiting" });
      expect(
        await call({ type: "toolCall", id: "extra", name: "echo", arguments: {} }),
      ).toMatchObject({ isError: true });
    } else if (mode !== "工具执行中断线") disconnect();
    expect((await finish()).stopReason).toBe("stop");
    expect(open).toHaveBeenCalledTimes(2);
    const blocks = client.prompt.mock.lastCall?.[1];
    expect(blocks?.[0]).toMatchObject({ text: expect.stringContaining(large_text) });
    expect(blocks?.filter((block) => block.type === "image")).toEqual([image_result]);
  },
);
