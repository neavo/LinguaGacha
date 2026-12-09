import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AcpClient, model_options, to_acp_prompt_blocks } from "./acp-client";
import type { AcpProcess } from "./acp-process";

function connect(
  observe: ConstructorParameters<typeof AcpClient>[1] = () => {},
  observe_auth: ConstructorParameters<typeof AcpClient>[2] = () => {},
  report: ConstructorParameters<typeof AcpClient>[3] = () => {},
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = Promise.withResolvers<void>();
  const proc = {
    child: { stdin, stdout, stderr },
    cwd: "",
    track_session: () => {},
    should_rotate: false,
    close: vi.fn(async () => {}),
    exited: exit.promise,
  } satisfies AcpProcess;
  return {
    stdin,
    stdout,
    stderr,
    exit: exit.resolve,
    close: proc.close,
    client: new AcpClient(proc, observe, observe_auth, report),
  };
}

const send = (stream: PassThrough, frame: object) => stream.write(JSON.stringify(frame) + "\n");
const read_rpc = (stream: PassThrough) =>
  JSON.parse(stream.read().toString()) as {
    id: number;
    method: string;
    params: Record<string, unknown>;
  };

it("仅放行产品桥接工具权限、跨块读帧并拒绝超限帧，退出脱敏诊断且写端关闭无残留定时器", async () => {
  // 1. 权限过滤：拒绝原生工具和其他 MCP，放行 linguagacha
  const report = vi.fn();
  const perm = connect(undefined, undefined, report);
  const outcomes = [];
  for (const toolCall of [
    { name: "write_file" },
    { name: "call_mcp_tool", rawInput: { ServerName: "other" } },
    { name: "call_mcp_tool", rawInput: { ServerName: "linguagacha" } },
    { name: "mcp_linguagacha_workspace" },
  ]) {
    send(perm.stdout, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: { toolCall, options: [{ kind: "allow_once", optionId: "once" }] },
    });
    outcomes.push(JSON.parse(perm.stdin.read().toString()).result.outcome);
  }
  expect(outcomes).toEqual([
    { outcome: "cancelled" },
    { outcome: "cancelled" },
    { outcome: "selected", optionId: "once" },
    { outcome: "selected", optionId: "once" },
  ]);
  expect(report).toHaveBeenCalledTimes(2);

  // 2. 退出保留末行诊断并脱敏 Bearer 凭据
  const crashed = connect();
  const crashed_prompt = crashed.client.prompt("s", [], new AbortController().signal, () => {});
  crashed.stdin.read();
  crashed.stderr.write("diagnostic line\nAuthorization: Bearer");
  crashed.stderr.write(" fixture-secret");
  crashed.exit();
  await expect(crashed_prompt).rejects.toMatchObject({
    diagnostic_context: { stderr: "diagnostic line\nAuthorization: Bearer [redacted]" },
  });

  // 3. 跨块读帧释放定时器、超限帧强制关闭；写端报错仍收末帧且退出无残留定时器
  vi.useFakeTimers();
  try {
    const framed = connect();
    const init = framed.client.initialize("test", new AbortController().signal);
    framed.stdout.write('startup noise\n{"id":1,');
    framed.stdout.write('"result":{"protocolVersion":1}}\n');
    await init;
    expect(vi.getTimerCount()).toBe(0);
    const oversized = framed.client.new_session([], new AbortController().signal);
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 33; i++) framed.stdout.write(chunk);
    await expect(oversized).rejects.toThrow("ACP frame too large");
    expect(framed.close).toHaveBeenCalledOnce();

    const broken = connect();
    const p = broken.client.initialize("test", new AbortController().signal);
    const rpc = read_rpc(broken.stdin);
    broken.stdin.emit("error", new Error("write closed"));
    broken.stdin.end();
    expect(() =>
      send(broken.stdout, {
        id: 99,
        method: "session/request_permission",
        params: { toolCall: { name: "write_file" }, options: [] },
      }),
    ).not.toThrow();
    send(broken.stdout, { id: rpc.id, result: { protocolVersion: 1 } });
    await expect(p).resolves.toBeUndefined();
    broken.exit();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("过滤重试噪音并升格协议错误，同时保留正常与多段警告译文", async () => {
  const { client, stdin, stdout } = connect();
  const chunks: string[] = [];
  const run = (texts: string[]) => {
    const pending = client.prompt("session", [], new AbortController().signal, (c) =>
      chunks.push(c.text),
    );
    const rpc = read_rpc(stdin);
    for (const text of texts) {
      send(stdout, {
        method: "session/update",
        params: {
          sessionId: "session",
          update: { sessionUpdate: "agent_message_chunk", content: { text } },
        },
      });
    }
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
    diagnostic_context: { status: 429, retryable: true },
  });
  await expect(
    run(["\n⚠ INVALID_ARGUMENT (code 400): Invalid image payload\n"]),
  ).rejects.toMatchObject({
    code: "model.provider_failed",
    diagnostic_context: { status: 400, retryable: false },
  });
});

it("按握手能力驱动 session/list、配置探测、usage 回传、关闭及媒体资源块", async () => {
  const observed = vi.fn();
  const auth = vi.fn();
  const { client, stdin, stdout } = connect(observed, auth);
  client.process.cwd = "fixture-cwd";

  const init = client.initialize("test", new AbortController().signal);
  send(stdout, {
    id: read_rpc(stdin).id,
    result: {
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: { close: {}, list: {} },
        promptCapabilities: { audio: true, embeddedContext: true },
      },
    },
  });
  await init;

  const check = client.check_auth(new AbortController().signal);
  const list_rpc = read_rpc(stdin);
  expect(list_rpc).toMatchObject({ method: "session/list", params: { cwd: "fixture-cwd" } });
  send(stdout, { id: list_rpc.id, result: { sessions: [] } });
  await check;
  expect(auth).toHaveBeenLastCalledWith("connected");

  const open = client.new_session([], new AbortController().signal);
  send(stdout, {
    id: read_rpc(stdin).id,
    result: {
      sessionId: "s",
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
  await open;

  const select = client.select("s", "m", "HIGH", new AbortController().signal);
  const sel_rpc = read_rpc(stdin);
  expect(sel_rpc).toMatchObject({
    method: "session/set_config_option",
    params: { configId: "thinking_level", value: "high" },
  });
  send(stdout, {
    id: sel_rpc.id,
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
  await select;
  expect(observed).toHaveBeenCalledWith("m", { levels: ["DEFAULT", "LOW", "HIGH"] });

  // usage_update 汇总最大 used 与窗口大小
  for (const [frames, expected] of [
    [[0, 3, 5, 0], 5],
    [[0], undefined],
  ] as const) {
    const p = client.prompt("s", [], new AbortController().signal, () => {});
    const rpc = read_rpc(stdin);
    for (const used of frames) {
      send(stdout, {
        method: "session/update",
        params: {
          sessionId: "s",
          update: { sessionUpdate: "usage_update", used, size: 1_048_576 },
        },
      });
    }
    send(stdout, { id: rpc.id, result: { stopReason: "end_turn", usage: { totalTokens: 8 } } });
    expect((await p).context_used).toBe(expected);
  }
  expect(observed).toHaveBeenCalledWith("m", { window: 1_048_576 });

  const probe = client.probe_models(
    "s",
    [{ id: "m" }, { id: "orch" }],
    new AbortController().signal,
  );
  send(stdout, {
    id: read_rpc(stdin).id,
    result: { configOptions: [{ id: "model", currentValue: "orch" }] },
  });
  await probe;
  expect(observed).toHaveBeenCalledWith("orch", { levels: ["DEFAULT"] });

  // 音视频资源块与 JSON-RPC -32602 不可重试；无能力握手在发送前拒绝
  const media_blocks = to_acp_prompt_blocks([
    { type: "audio", mime_type: "audio/mpeg", data: "YXVk" },
    { type: "video", mime_type: "video/mp4", data: "dmlk" },
  ]);
  const media_req = client.prompt("s", media_blocks, new AbortController().signal, () => {});
  const media_rpc = read_rpc(stdin);
  expect(media_rpc.params.prompt).toEqual([
    { type: "audio", mimeType: "audio/mpeg", data: "YXVk" },
    {
      type: "resource",
      resource: { uri: "attachment://media-1", mimeType: "video/mp4", blob: "dmlk" },
    },
  ]);
  send(stdout, { id: media_rpc.id, error: { code: -32602, message: "media exceeds 20MB" } });
  await expect(media_req).rejects.toMatchObject({
    code: "model.provider_failed",
    diagnostic_context: { provider_code: -32602, retryable: false },
  });

  const closing = client.close_session("s");
  const close_rpc = read_rpc(stdin);
  expect(close_rpc).toMatchObject({ method: "session/close", params: { sessionId: "s" } });
  send(stdout, { id: close_rpc.id, result: {} });
  await closing;

  const legacy = connect();
  const legacy_init = legacy.client.initialize("test", new AbortController().signal);
  send(legacy.stdout, { id: read_rpc(legacy.stdin).id, result: { protocolVersion: 1 } });
  await legacy_init;
  for (const block of media_blocks) {
    await expect(
      legacy.client.prompt("s", [block], new AbortController().signal, () => {}),
    ).rejects.toMatchObject({
      code: "model.provider_failed",
      diagnostic_context: { retryable: false },
    });
  }
  expect(legacy.stdin.read()).toBeNull();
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
