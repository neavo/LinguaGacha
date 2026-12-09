import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AcpClient, model_options, to_acp_prompt_blocks } from "./acp-client";
import type { AcpProcess } from "./acp-process";

function connect(
  observe: ConstructorParameters<typeof AcpClient>[1] = () => {},
  observe_auth: ConstructorParameters<typeof AcpClient>[2] = () => {},
  report: ConstructorParameters<typeof AcpClient>[3] = () => {},
) {
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  const exit = Promise.withResolvers<void>();
  const process = {
    child: { stdin, stdout, stderr },
    cwd: "",
    track_session: () => {},
    should_rotate: false,
    close: vi.fn(async () => {}),
    exited: exit.promise,
  } satisfies AcpProcess;
  const client = new AcpClient(process, observe, observe_auth, report);
  return { stdin, stdout, stderr, exit: exit.resolve, close: process.close, client };
}

function send(stream: PassThrough, frame: object) {
  stream.write(JSON.stringify(frame) + "\n");
}

function request(stream: PassThrough) {
  return JSON.parse(stream.read().toString()) as {
    id: number;
    method: string;
    params: Record<string, unknown>;
  };
}

it("CLI 回退到原生工具或其他 MCP 服务时拒绝授权并上报，仅为产品桥接工具选择单次许可", () => {
  const report = vi.fn();
  const { stdin, stdout } = connect(undefined, undefined, report);
  const outcomes = [];
  for (const toolCall of [
    { name: "write_file" },
    { name: "call_mcp_tool", rawInput: { ServerName: "other" } },
    { name: "call_mcp_tool", rawInput: { ServerName: "linguagacha" } },
    { name: "mcp_linguagacha_workspace" },
  ]) {
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: { toolCall, options: [{ kind: "allow_once", optionId: "once" }] },
      }) + "\n",
    );
    outcomes.push(JSON.parse(stdin.read().toString()).result.outcome);
  }
  expect(outcomes).toEqual([
    { outcome: "cancelled" },
    { outcome: "cancelled" },
    { outcome: "selected", optionId: "once" },
    { outcome: "selected", optionId: "once" },
  ]);
  expect(report).toHaveBeenCalledTimes(2);
});

it("跨块读取回执，及时释放已完成 RPC 的定时器，拒绝超限的未完成帧", async () => {
  vi.useFakeTimers();
  try {
    const { client, stdout, close } = connect();
    const pending = client.initialize("test", new AbortController().signal);
    stdout.write('startup noise\n{"id":1,');
    stdout.write('"result":{"protocolVersion":1}}\n');
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    const next = client.new_session([], new AbortController().signal);
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 33; i++) stdout.write(chunk);
    await expect(next).rejects.toThrow("ACP frame too large");
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("退出保留末行诊断并脱敏凭据", async () => {
  const { client, stderr, exit, stdin } = connect();
  const prompt = client.prompt("session", [], new AbortController().signal, () => {});
  stdin.read();
  stderr.write("diagnostic line\nAuthorization: Bearer");
  stderr.write(" fixture-secret");
  exit();
  await expect(prompt).rejects.toMatchObject({
    diagnostic_context: { stderr: "diagnostic line\nAuthorization: Bearer [redacted]" },
  });
});

it("过滤重试噪音并升格协议错误，同时保留正常与多段警告译文", async () => {
  const { client, stdin, stdout } = connect();
  const chunks: string[] = [];
  const run = (texts: string[]) => {
    const pending = client.prompt("session", [], new AbortController().signal, (chunk) =>
      chunks.push(chunk.text),
    );
    const rpc = request(stdin);
    for (const text of texts)
      send(stdout, {
        method: "session/update",
        params: {
          sessionId: "session",
          update: { sessionUpdate: "agent_message_chunk", content: { text } },
        },
      });
    send(stdout, { id: rpc.id, result: { stopReason: "end_turn" } });
    return pending;
  };

  await run([
    "\n⚠ Model produced invalid output.\n",
    "API key not valid. Please pass a valid API key.",
    "⚠ agent executor error: quoted text\n\n正文",
  ]);
  expect(chunks).toEqual([
    "API key not valid. Please pass a valid API key.",
    "⚠ agent executor error: quoted text\n\n正文",
  ]);

  await expect(
    run(["⚠ Individual quota reached in this region. Resets in 2m30s."]),
  ).rejects.toMatchObject({
    code: "model.provider_failed",
    public_details: { status: 429 },
    diagnostic_context: { status: 429, retryable: true, retry_after_ms: 150_000 },
  });
  await expect(run(["⚠ agent executor error: RESOURCE_EXHAUSTED (code 8)"])).rejects.toMatchObject({
    code: "model.provider_failed",
    public_details: { status: 429 },
    diagnostic_context: { status: 429, retryable: true },
  });
  await expect(
    run(["\n⚠ INVALID_ARGUMENT (code 400): Invalid image payload\n"]),
  ).rejects.toMatchObject({
    code: "model.provider_failed",
    public_details: { status: 400 },
    diagnostic_context: { status: 400, retryable: false },
  });
});

it("按对象能力启用 session/list 与 session/close，并兼容对端配置项", async () => {
  const observed = vi.fn();
  const auth = vi.fn();
  const { client, stdin, stdout } = connect(observed, auth);
  client.process.cwd = "fixture-cwd";
  const initialize = client.initialize("test", new AbortController().signal);
  const initialize_rpc = request(stdin);
  send(stdout, {
    id: initialize_rpc.id,
    result: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {}, list: {} } },
    },
  });
  await initialize;
  const checking = client.check_auth(new AbortController().signal);
  const list_rpc = request(stdin);
  expect(list_rpc).toMatchObject({ method: "session/list", params: { cwd: "fixture-cwd" } });
  send(stdout, { id: list_rpc.id, result: { sessions: [] } });
  await checking;
  expect(auth).toHaveBeenLastCalledWith("connected");

  const opening = client.new_session([], new AbortController().signal);
  const new_rpc = request(stdin);
  send(stdout, {
    id: new_rpc.id,
    result: {
      sessionId: "session",
      configOptions: [
        { id: "model", currentValue: "m", options: [{ value: "m" }] },
        {
          id: "thinking_level",
          category: "thought_level",
          currentValue: "low",
          options: [{ value: "low" }, { value: "high" }],
        },
      ],
    },
  });
  await opening;
  const selecting = client.select("session", "m", "HIGH", new AbortController().signal);
  const select_rpc = request(stdin);
  expect(select_rpc).toMatchObject({
    method: "session/set_config_option",
    params: { configId: "thinking_level", value: "high" },
  });
  send(stdout, {
    id: select_rpc.id,
    result: {
      configOptions: [
        { id: "model", currentValue: "m" },
        {
          id: "thinking_level",
          category: "thought_level",
          currentValue: "high",
          options: [{ value: "low" }, { value: "high" }],
        },
      ],
    },
  });
  await selecting;
  expect(observed).toHaveBeenCalledWith("m", { levels: ["DEFAULT", "LOW", "HIGH"] });

  const window = 1_048_576;
  for (const [frames, expected] of [
    [[0, 3, 5, 0], 5],
    [[0], undefined],
  ] as const) {
    observed.mockClear();
    const pending = client.prompt("session", [], new AbortController().signal, () => {});
    const rpc = request(stdin);
    for (const used of frames) {
      send(stdout, {
        method: "session/update",
        params: {
          sessionId: "session",
          update: { sessionUpdate: "usage_update", used, size: window },
        },
      });
    }
    const result = { stopReason: "end_turn", usage: { totalTokens: 8 } };
    send(stdout, { id: rpc.id, result });
    const reply = await pending;
    expect(reply.result).toEqual(result);
    expect(reply.context_used).toBe(expected);
  }
  expect(observed).toHaveBeenCalledWith("m", { window });

  const probing = client.probe_models(
    "session",
    [{ id: "m" }, { id: "orch" }],
    new AbortController().signal,
  );
  const probe_rpc = request(stdin);
  expect(probe_rpc).toMatchObject({
    method: "session/set_config_option",
    params: { sessionId: "session", configId: "model", value: "orch" },
  });
  send(stdout, {
    id: probe_rpc.id,
    result: { configOptions: [{ id: "model", currentValue: "orch" }] },
  });
  await probing;
  expect(observed).toHaveBeenCalledWith("orch", { levels: ["DEFAULT"] });

  const closing = client.close_session("session");
  const close_rpc = request(stdin);
  expect(close_rpc).toMatchObject({ method: "session/close", params: { sessionId: "session" } });
  send(stdout, { id: close_rpc.id, result: {} });
  await closing;

  expect(
    model_options({
      configOptions: [
        {
          id: "model",
          options: [{ value: "MODEL_PLACEHOLDER_INTERNAL" }, { value: "m", name: "Model" }],
        },
      ],
    }),
  ).toEqual([{ id: "m", name: "Model" }]);
});

it("写端报错或关闭时仍接收 stdout 末帧，忽略反向请求且退出后无残留定时器", async () => {
  vi.useFakeTimers();
  try {
    const { client, stdin, stdout, exit } = connect();
    const pending = client.initialize("test", new AbortController().signal);
    const rpc = request(stdin);
    stdin.emit("error", new Error("write side closed"));
    stdin.end();
    expect(() =>
      send(stdout, {
        id: 99,
        method: "session/request_permission",
        params: { toolCall: { name: "write_file" }, options: [] },
      }),
    ).not.toThrow();
    send(stdout, { id: rpc.id, result: { protocolVersion: 1 } });
    await expect(pending).resolves.toBeUndefined();
    exit();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("按握手能力发送音频与视频资源块，并将 JSON-RPC 参数错误标为不可重试", async () => {
  const blocks = to_acp_prompt_blocks([
    { type: "audio", mime_type: "audio/mpeg", data: "YXVk" },
    { type: "video", mime_type: "video/mp4", data: "dmlk" },
  ]);

  const legacy = connect();
  const legacy_init = legacy.client.initialize("test", new AbortController().signal);
  send(legacy.stdout, { id: request(legacy.stdin).id, result: { protocolVersion: 1 } });
  await legacy_init;
  for (const block of blocks) {
    await expect(
      legacy.client.prompt("session", [block], new AbortController().signal, () => {}),
    ).rejects.toMatchObject({
      code: "model.provider_failed",
      diagnostic_context: { retryable: false },
    });
  }
  expect(legacy.stdin.read()).toBeNull();

  const { client, stdin, stdout } = connect();
  const init = client.initialize("test", new AbortController().signal);
  send(stdout, {
    id: request(stdin).id,
    result: {
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { audio: true, embeddedContext: true } },
    },
  });
  await init;

  const sent = client.prompt("session", blocks, new AbortController().signal, () => {});
  const prompt_rpc = request(stdin);
  expect(prompt_rpc).toMatchObject({
    method: "session/prompt",
    params: {
      sessionId: "session",
      prompt: [
        { type: "audio", mimeType: "audio/mpeg", data: "YXVk" },
        {
          type: "resource",
          resource: { uri: "attachment://media-1", mimeType: "video/mp4", blob: "dmlk" },
        },
      ],
    },
  });
  send(stdout, { id: prompt_rpc.id, error: { code: -32602, message: "media exceeds 20MB limit" } });
  await expect(sent).rejects.toMatchObject({
    code: "model.provider_failed",
    diagnostic_context: { provider_code: -32602, retryable: false },
  });
});
