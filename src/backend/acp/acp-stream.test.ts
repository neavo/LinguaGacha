import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { expect, it, vi } from "vitest";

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

it.each(["长工具超时同会话投递", "含图结果立即转交投递", "收束失败降级冷回放保留图片"])(
  "工具转交经 session/prompt 投递结果：%s",
  async (mode) => {
    vi.useFakeTimers();
    const { client, streams, open } = create_fixture();
    const first_prompt = Promise.withResolvers<AcpPromptResult>();
    client.prompt.mockImplementationOnce((_id, _blocks, signal, update) => {
      signal.addEventListener("abort", () => first_prompt.reject(signal.reason), { once: true });
      return first_prompt.promise.then(
        (res) => (update({ type: "text", text: "ignored handoff ack" }), res),
      );
    });
    client.prompt.mockResolvedValueOnce({
      result: {
        stopReason: "stop",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      },
      context_used: 120,
    });
    let call_reply!: Promise<unknown>;
    const mock = vi
      .spyOn(bridge, "open_mcp_bridge")
      .mockImplementationOnce(async (_tools, _ver, call) => {
        call_reply = call({
          type: "toolCall",
          id: "slow-1",
          name: "echo",
          arguments: { job: "ch1" },
        });
        return {
          descriptor: { type: "http", name: "linguagacha", url: "http://localhost", headers: [] },
          close: async () => {},
        };
      });
    const messages: Message[] = [{ role: "user", content: "run slow job", timestamp: 1 }];
    const image = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
    try {
      const first_run = run_chat(streams, "long-chat", messages);
      await vi.advanceTimersByTimeAsync(50);
      const answer = await first_run;
      if (mode !== "含图结果立即转交投递") {
        await vi.advanceTimersByTimeAsync(150_000);
        if (mode === "长工具超时同会话投递")
          first_prompt.resolve({ result: { stopReason: "end_turn" } });
        else first_prompt.reject(new Error("handoff settle failed"));
        await vi.advanceTimersByTimeAsync(0);
      }
      messages.push(answer, {
        role: "toolResult",
        toolCallId: "slow-1",
        toolName: "echo",
        content: [{ type: "text", text: "all translated" }, image],
        isError: false,
        timestamp: 2,
      });
      const pending = run_chat(streams, "long-chat", messages);
      if (mode === "含图结果立即转交投递") {
        await vi.advanceTimersByTimeAsync(0);
        first_prompt.resolve({ result: { stopReason: "end_turn" } });
      }
      expect(await call_reply).toEqual({
        content: [{ type: "text", text: expect.stringContaining("TOOL_PENDING") }],
        isError: false,
      });
      const finished = await pending;
      expect(finished.stopReason).toBe("stop");
      expect(finished.content.some((b) => b.type === "text" && b.text.includes("ignored"))).toBe(
        false,
      );
      if (mode === "收束失败降级冷回放保留图片") {
        expect(open).toHaveBeenCalledTimes(2);
        expect(client.prompt.mock.lastCall?.[1]).toContainEqual(image);
      } else {
        expect(open).toHaveBeenCalledTimes(1);
        expect(client.prompt.mock.lastCall?.[1]).toEqual([
          {
            type: "text",
            text: expect.stringContaining('[Tool result: echo({"job":"ch1"})]\nall translated'),
          },
          image,
        ]);
      }
    } finally {
      vi.useRealTimers();
      await streams.dispose();
      mock.mockRestore();
    }
  },
);
