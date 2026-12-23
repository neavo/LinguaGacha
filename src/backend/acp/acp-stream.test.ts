import { normalizeContext, type Message, type Model, type ToolCall } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { expect, it, onTestFinished, vi } from "vitest";

import { create_provider_error } from "../network/provider-error";
import type { AcpMcpServerConfig } from "./acp-process";
import {
  AcpClient,
  AcpSteerRejectedError,
  empty_acp_usage,
  type AcpChunk,
  type AcpPromptHandle,
  type AcpPromptResult,
} from "./acp-client";
import * as bridge from "./acp-mcp-bridge";
import { AcpStreams } from "./acp-stream";
import type { ToolResultMessage } from "./acp-prompt";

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
const echo = { name: "echo", description: "", parameters: { type: "object" as const } };
const image = { type: "image", data: "dGVzdA==", mimeType: "image/png" } as const;
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const finished = { result: { stopReason: "end_turn" }, last_total_tokens: 59 };

/** 每个逻辑请求有独立的用量与终态。只有需要控制交接顺序的用例才挂起请求。 */
function handle(done = Promise.resolve<AcpPromptResult>(finished)): AcpPromptHandle {
  return {
    done,
    usage: { ...empty_acp_usage(), input: 50, output: 9 },
    steer: vi.fn(async () => {}),
    set_tool_wait: vi.fn(),
  };
}

/** 只替换进程和 MCP 入口。消息仍通过真实的 Pi 流提交。 */
function fixture() {
  const client = vi.mockObject(AcpClient.prototype);
  const exits: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const release = vi.fn(async () => {});
  const report = vi.fn();
  const config = { url: "http://127.0.0.1:1/mcp", authorization: "Bearer fixture" };
  const wait_tools_listed = vi.fn(async () => {});
  const bridge_close = vi.fn(async () => {});
  const open_bridge = vi
    .spyOn(bridge, "open_mcp_bridge")
    .mockImplementation(async () => ({ config, wait_tools_listed, close: bridge_close }));
  const open = vi.fn(async (_mcp: AcpMcpServerConfig | undefined, _signal: AbortSignal) => {
    const exited = Promise.withResolvers<void>();
    exits.push(exited);
    return {
      client: Object.assign(Object.create(client), {
        process: { exited: exited.promise },
      }) as AcpClient,
      release,
    };
  });
  client.new_session.mockResolvedValue({ sessionId: "s" });
  client.select.mockResolvedValue();
  client.close_session.mockResolvedValue();
  client.start_prompt.mockImplementation(() => handle());
  const streams = new AcpStreams(open, () => "test", report);
  onTestFinished(async () => {
    await streams.dispose();
    open_bridge.mockRestore();
  });

  const messages: Message[] = [user("开始")];
  let boundary = Symbol();
  const run = (chat = "chat", tools = [echo], systemPrompt = "test", signal?: AbortSignal) =>
    streams
      .stream("DEFAULT", chat, () => boundary)(
        model,
        normalizeContext({ messages, tools, systemPrompt }),
        { sessionId: chat, ...(signal && { signal }) },
      )
      .result();

  return {
    client,
    streams,
    run,
    messages,
    open,
    exits,
    release,
    report,
    config,
    open_bridge,
    wait_tools_listed,
    bridge_close,
    fork: () => {
      boundary = Symbol();
    },
  };
}

/** 给工具回填留出由测试驱动的等待点，取消时模拟 CLI 在宽限内返回用量。 */
async function start_tools() {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<AcpPromptResult>();
  const prompt = handle(done.promise);
  const steer = vi.fn<AcpPromptHandle["steer"]>().mockResolvedValue();
  let emit!: (chunk: AcpChunk) => void;
  f.client.start_prompt.mockImplementationOnce((_id, _blocks, signal, update) => {
    emit = update;
    signal.addEventListener("abort", () => done.reject(signal.reason), { once: true });
    started.resolve();
    return { ...prompt, steer };
  });
  let turn = f.run();
  await started.promise;
  const on_call = f.open_bridge.mock.lastCall![2];

  function call(id: string, controller = new AbortController()) {
    const tool: ToolCall = {
      type: "toolCall",
      id,
      name: echo.name,
      arguments: { id },
      thoughtSignature: "internal-sig",
    };
    return on_call(tool, controller.signal);
  }
  // 先等待调用写入 Pi 历史，再用同一身份回填结果。
  async function respond(
    id: string,
    content: ToolResultMessage["content"] = [text(id)],
    isError = false,
  ) {
    const message = await turn;
    expect(message).toMatchObject({ stopReason: "toolUse", content: [{ id }] });
    f.messages.push(message, {
      role: "toolResult",
      toolCallId: id,
      toolName: echo.name,
      content,
      isError,
      timestamp: 2,
    });
    turn = f.run();
  }
  return {
    ...f,
    call,
    respond,
    done,
    steer,
    finish: () => turn,
    emit: (chunk: AcpChunk) => emit(chunk),
  };
}

it("暖会话只发送增量，分支与工具变化更换进程，系统指令变化重建会话", async () => {
  const f = fixture();
  const answer = await f.run();
  expect(f.open.mock.lastCall?.[0]).toEqual(f.config);
  f.messages.push(answer, user("继续"));
  await f.streams.close_session("chat", true);
  expect(f.release).not.toHaveBeenCalled();
  await f.run("chat", [echo], "test", AbortSignal.abort());
  f.messages.push(await f.run());
  expect(f.client.start_prompt.mock.lastCall?.[1]).toEqual([text("继续")]);
  expect(f.client.new_session).toHaveBeenCalledOnce();

  f.fork();
  f.messages.push(user("分支"));
  f.messages.push(await f.run());
  expect(f.open).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.client.start_prompt.mock.lastCall?.[1])).toContain("开始");
  f.messages.push(user("变更指令"));
  f.messages.push(await f.run("chat", [echo], "新的系统指令"));
  expect(f.open).toHaveBeenCalledTimes(2);
  expect(f.client.new_session.mock.lastCall?.[1]).toBe("新的系统指令");
  f.messages.push(user("变更工具"));
  await f.run("chat", [{ ...echo, name: "next" }]);
  expect(f.open).toHaveBeenCalledTimes(3);
});

it("并发对话独占租约，空闲进程退出只回收对应绑定", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<AcpPromptResult>();
  f.client.start_prompt.mockImplementation(() => handle(gate.promise));
  const all = Promise.all(["a", "b", "c"].map((id) => f.run(id)));
  await vi
    .waitFor(() => expect(f.client.start_prompt).toHaveBeenCalledTimes(3))
    .finally(() => gate.resolve(finished));
  expect((await all).every((m) => m.stopReason === "stop")).toBe(true);
  f.exits[0]!.resolve();
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce());
  await f.streams.dispose();
  expect(f.release).toHaveBeenCalledTimes(3);
});

it("无工具流归还共享会话，清理异常不覆盖生成结果", async () => {
  const f = fixture();
  const error = new Error("close failed");
  f.client.close_session.mockRejectedValueOnce(error);
  expect((await f.run("shared", [])).stopReason).toBe("stop");
  expect(f.open.mock.lastCall?.[0]).toBeUndefined();
  expect(f.report).toHaveBeenCalledWith(error);
});

it("工具未加载时关闭桥与进程，禁止无工具推理", async () => {
  const f = fixture();
  f.wait_tools_listed.mockRejectedValueOnce(create_provider_error("tools unavailable"));
  expect((await f.run()).stopReason).toBe("error");
  expect(f.client.start_prompt).not.toHaveBeenCalled();
  expect(f.bridge_close).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
});

it("供应商限流仍由 Pi 识别和重试", async () => {
  const f = fixture();
  f.client.start_prompt.mockImplementationOnce(() =>
    handle(Promise.reject(create_provider_error("Quota exceeded.", 429, { retryable: true }))),
  );
  expect(isRetryableAssistantError(await f.run())).toBe(true);
});

it.each([4184, undefined])("短结果按到达顺序直返，窗口取最后读数或估算 · %s", async (used) => {
  const f = await start_tools();
  const a = f.call("a"),
    b = f.call("b");
  await f.respond("a");
  expect(await a).toEqual({ content: [text("a")], isError: false });
  await f.respond("b", [text("b".repeat(400))], true);
  expect(await b).toMatchObject({ isError: true });
  f.done.resolve({ ...finished, ...(used && { context_used: used }) });
  const result = await f.finish();
  const tokens = calculateContextTokens(result.usage);
  if (used) expect(tokens).toBe(used);
  else expect(tokens).toBeGreaterThan(estimateMessageTokens(f.messages.at(-1)!));
  expect(f.steer).not.toHaveBeenCalled();
});

it("切换历史边界时丢弃旧连接，冷回放只包含已执行工具的参数与结果", async () => {
  const f = await start_tools();
  const a = f.call("a"),
    b = f.call("b");
  f.fork();
  await f.respond("a");
  expect(await Promise.all([a, b])).toEqual(
    Array(2).fill(expect.objectContaining({ isError: true })),
  );
  expect((await f.finish()).stopReason).toBe("stop");
  const sent = f.client.start_prompt.mock.lastCall?.[1] ?? [];
  expect(sent).toContainEqual({
    type: "text",
    text: expect.stringMatching(/Tool result: echo.*"a"/u),
  });
  expect(JSON.stringify(sent)).not.toContain("internal-sig");
});

it("长工具等待真实结果，已发出追加但未确认时到达的下一项仍能执行", async () => {
  vi.useFakeTimers();
  try {
    const f = await start_tools();
    const gate = Promise.withResolvers<void>();
    f.steer.mockReturnValueOnce(gate.promise);
    const returned = vi.fn();
    const reply = f.call("long").then(returned);
    await vi.advanceTimersByTimeAsync(185_000);
    expect(returned).not.toHaveBeenCalled();
    await f.respond("long", [text("说明"), image], true);
    expect(f.steer).toHaveBeenCalledOnce();
    expect(returned).not.toHaveBeenCalled();
    const next = f.call("next");
    gate.resolve();
    await reply;
    expect(returned).toHaveBeenCalledWith(expect.objectContaining({ isError: true }));
    await f.respond("next");
    expect(await next).toMatchObject({ content: [text("next")] });
    f.emit(text("完成"));
    f.done.resolve(finished);
    const answer = await f.finish();
    expect(answer).toMatchObject({ stopReason: "stop", content: [text("完成")] });
    f.messages.push(answer, user("继续"));
    await f.run();
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.client.start_prompt.mock.lastCall?.[1]).toEqual([text("继续")]);
  } finally {
    vi.useRealTimers();
  }
});

it("已排队的调用先交给 Pi，等全部回填再按顺序追加一次", async () => {
  const f = await start_tools();
  const a = f.call("a"),
    b = f.call("b");
  await f.respond("a", [image]);
  expect(f.steer).not.toHaveBeenCalled();
  await f.respond("b");
  await Promise.all([a, b]);
  expect(f.steer).toHaveBeenCalledOnce();
  expect(f.steer.mock.calls[0]![0]).toEqual([
    { type: "text", text: expect.stringContaining('"a"') },
    image,
    { type: "text", text: expect.stringContaining('"b"') },
  ]);
  f.done.resolve(finished);
  expect((await f.finish()).stopReason).toBe("stop");
});

it.each(["立即拒绝", "接替请求拒绝", "恢复失败"])(
  "尚未输出的明确拒绝只恢复一次 · %s",
  async (mode) => {
    const f = await start_tools();
    const error = new AcpSteerRejectedError(new Error("invalid image"));
    if (mode === "立即拒绝") f.steer.mockRejectedValueOnce(error);
    if (mode === "恢复失败")
      f.client.start_prompt.mockImplementationOnce(() => handle(Promise.reject(error)));
    const reply = f.call("img");
    await f.respond("img", [image]);
    const ack = await reply;
    if (mode !== "立即拒绝") f.done.reject(error);
    else expect(ack).toMatchObject({ isError: true });
    const answer = await f.finish();
    expect(f.open).toHaveBeenCalledTimes(2);
    expect(answer.stopReason).toBe(mode === "恢复失败" ? "error" : "stop");
    expect(answer.usage).toMatchObject({ input: 100, output: 18 });
    const blocks = f.client.start_prompt.mock.lastCall?.[1] ?? [];
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(1);
  },
);

it("已经公开正文时不再重放被拒请求", async () => {
  const f = await start_tools();
  const reply = f.call("img");
  await f.respond("img", [image]);
  await reply;
  f.emit(text("已公开"));
  f.done.reject(new AcpSteerRejectedError(new Error("rejected")));
  expect(await f.finish()).toMatchObject({ stopReason: "error", content: [text("已公开")] });
  expect(f.open).toHaveBeenCalledOnce();
});

it("交接期间到达的调用没有交给 Pi 时，追加拒绝必须明确失败", async () => {
  const f = await start_tools();
  const gate = Promise.withResolvers<void>();
  f.steer.mockReturnValueOnce(gate.promise);
  const first = f.call("first");
  await f.respond("first", [image]);
  const late = f.call("late");
  gate.reject(new AcpSteerRejectedError(new Error("rejected")));
  expect(await Promise.all([first, late])).toEqual(
    Array(2).fill(expect.objectContaining({ isError: true })),
  );
  expect((await f.finish()).stopReason).toBe("error");
  expect(f.open).toHaveBeenCalledOnce();
});

it("同一对话的重入请求不能关闭正在生成的原请求", async () => {
  const f = await start_tools();
  const other = f.run();
  f.emit(text("第一轮"));
  f.done.resolve(finished);
  expect(await f.finish()).toMatchObject({ stopReason: "stop", content: [text("第一轮")] });
  expect((await other).stopReason).toBe("error");
});

it.each(["断线", "进程异常", "提前结束"])("等待回填期间的%s必须在本次回填时报告", async (mode) => {
  const f = await start_tools();
  const socket = new AbortController();
  const a = f.call("a"),
    b = f.call("b", socket);
  const answer = await f.finish();
  if (mode === "断线") socket.abort(new Error("socket closed"));
  else if (mode === "进程异常") f.done.reject(new Error("process exited"));
  else f.done.resolve(finished);
  expect(await Promise.all([a, b])).toEqual(
    Array(2).fill(expect.objectContaining({ isError: true })),
  );
  f.messages.push(answer, {
    role: "toolResult",
    toolCallId: "a",
    toolName: "echo",
    content: [text("ok")],
    isError: false,
    timestamp: 2,
  });
  expect(await f.run()).toMatchObject({ stopReason: "error", usage: { input: 50, output: 9 } });
  expect(f.open).toHaveBeenCalledOnce();
});

it("停止轮次会释放尚在等待的 MCP 连接", async () => {
  const f = await start_tools();
  const reply = f.call("a");
  await f.finish();
  await f.streams.close_session("chat", true);
  expect(await reply).toMatchObject({ isError: true });
  expect(f.release).toHaveBeenCalledOnce();
});

it("同一 chat 下不同 sessionId 的工具绑定互相隔离，关闭子会话不影响父会话", async () => {
  const f = fixture();
  const parent_started = Promise.withResolvers<void>();
  const parent_done = Promise.withResolvers<AcpPromptResult>();
  const sub_started = Promise.withResolvers<void>();
  const sub_done = Promise.withResolvers<AcpPromptResult>();
  let calls = 0;

  f.client.new_session
    .mockResolvedValueOnce({ sessionId: "acp-parent" })
    .mockResolvedValueOnce({ sessionId: "acp-sub" });
  f.client.start_prompt.mockImplementation((session_id, _blocks, _signal, on_chunk) => {
    calls += 1;
    if (session_id === "acp-parent") {
      queueMicrotask(() => {
        on_chunk(text("父会话输出"));
        parent_started.resolve();
      });
      return handle(parent_done.promise);
    }
    queueMicrotask(() => {
      on_chunk(text("子会话输出"));
      sub_started.resolve();
    });
    return handle(sub_done.promise);
  });

  const parent_boundary = Symbol();
  const sub_boundary = Symbol();
  const stream = f.streams.stream("DEFAULT", "chat", (sid) =>
    sid === "sub-session" ? sub_boundary : parent_boundary,
  );
  const parent_res = stream(
    model,
    normalizeContext({ messages: [user("父")], tools: [echo], systemPrompt: "p" }),
    {
      sessionId: "parent-session",
    },
  ).result();
  const sub_res = stream(
    model,
    normalizeContext({ messages: [user("子")], tools: [echo], systemPrompt: "s" }),
    {
      sessionId: "sub-session",
    },
  ).result();

  await Promise.all([parent_started.promise, sub_started.promise]);
  expect(calls).toBe(2);

  sub_done.resolve(finished);
  expect(await sub_res).toMatchObject({ stopReason: "stop", content: [text("子会话输出")] });

  // 仅关闭子会话 provider session，父会话必须继续平稳完成而不被释放。
  await f.streams.close_provider_session("sub-session");
  expect(f.release).toHaveBeenCalledTimes(1);

  parent_done.resolve(finished);
  expect(await parent_res).toMatchObject({ stopReason: "stop", content: [text("父会话输出")] });
});
