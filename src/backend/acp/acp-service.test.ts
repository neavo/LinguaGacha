import { PassThrough } from "node:stream";
import * as acp_process from "./acp-process";
import { read_model_request_snapshot } from "../llm/llm-request";
import { ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC } from "../../shared/model-auth";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { AcpService } from "./acp-service";

it("探活异常后允许重试，缺少 CLI 时复用未连接结果", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
  const publish = vi.fn();
  const service = new AcpService(
    () => root,
    () => "test",
    { resolveProxy: async () => "DIRECT" },
    undefined,
    publish,
  );
  const failure = new Error("ACP handshake timed out");
  const spawn = vi.spyOn(acp_process, "start_acp_process").mockRejectedValueOnce(failure);
  vi.stubEnv("PATH", root);
  vi.stubEnv("LOCALAPPDATA", root);
  vi.stubEnv("HOME", root);
  try {
    const first = service.check_status();
    expect(service.check_status()).toBe(first);
    await expect(first).rejects.toBe(failure);
    expect(publish).toHaveBeenLastCalledWith(ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, {
      snapshot: expect.objectContaining({ status: "disconnected" }),
    });
    expect((await service.check_status()).status).toBe("disconnected");
    await service.check_status();
    expect(spawn).toHaveBeenCalledTimes(2);
    await expect(service.list_models()).rejects.toMatchObject({
      code: "model.provider_failed",
      diagnostic_context: { reason: "acp_binary_not_found", retryable: false },
    });
  } finally {
    spawn.mockRestore();
    vi.unstubAllEnvs();
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("共享进程空闲时轮换、隔离并发会话，关闭时等待在途请求和进程退出", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
  const publish = vi.fn();
  const service = new AcpService(
    () => root,
    () => "test",
    { resolveProxy: async () => "DIRECT" },
    undefined,
    publish,
  );
  const model = read_model_request_snapshot(
    {
      provider: "antigravity",
      protocol: "antigravity-acp",
      model_id: "m",
      thinking: { level: "HIGH" },
    },
    { user_agent: "test" },
  );
  const prompts: { finish: () => void }[] = [];
  const systems: string[] = [];
  const closed_sessions: string[] = [];
  const closed = vi.fn();
  const closing = Promise.withResolvers<void>();
  const retiring = Promise.withResolvers<void>();
  let rotate = false;
  let hold_close = false;
  const track_session = vi.fn();
  let authenticated = true;
  let sequence = 0;
  // 只替换子进程。握手、会话配置、并发路由和事件广播均经过产品入口。
  const spawn = vi.spyOn(acp_process, "start_acp_process").mockImplementation(async () => {
    const stdin = new PassThrough(),
      stdout = new PassThrough();
    const exited = Promise.withResolvers<void>();
    const send = (frame: object) => stdout.write(JSON.stringify(frame) + "\n");
    stdin.on("data", (chunk: Buffer) => {
      const { method, params, id } = JSON.parse(chunk.toString());
      const result = (body: object) => send({ id, result: body });
      if (method === "initialize")
        result({
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { close: {}, list: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        });
      else if (method === "session/list") {
        if (authenticated) result({ sessions: [] });
        else send({ id, error: { code: -32000, message: "Sign in required" } });
      } else if (method === "session/new") {
        if (!authenticated) {
          send({ id, error: { code: -32000, message: "Sign in required" } });
          return;
        }
        if (params._meta) systems.push(params._meta.antigravity.systemPrompt.append);
        result({
          sessionId: String(++sequence),
          configOptions: [
            { id: "model", currentValue: "m", options: [{ value: "m" }, { value: "orch" }] },
            { id: "thought_level", currentValue: "high", options: [{ value: "high" }] },
          ],
        });
      } else if (method === "session/set_config_option") {
        result({
          configOptions: [{ id: "model", currentValue: params.value }],
        });
      } else if (method === "session/prompt") {
        const reason = prompts.length === 0 ? "end_turn" : "stop";
        prompts.push({
          finish: () => {
            send({
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { text: params.prompt[0].text },
                },
              },
            });
            result({ stopReason: reason });
          },
        });
      } else if (method === "session/close") {
        closed_sessions.push(String(params.sessionId));
        result({});
      } else throw new Error("Unexpected RPC: " + method);
    });
    return {
      track_session,
      get should_rotate() {
        return rotate;
      },
      cwd: root,
      child: { stdin, stdout, stderr: new PassThrough() },
      exited: exited.promise,
      close: async () => {
        if (!stdout.destroyed) {
          if (hold_close) {
            retiring.resolve();
            await closing.promise;
          }
          stdout.destroy();
          closed();
          exited.resolve();
        }
      },
    };
  });
  try {
    expect(await service.check_status()).toMatchObject({ status: "connected" });
    expect(track_session).not.toHaveBeenCalled();
    vi.useFakeTimers();
    expect(await service.list_models()).toEqual([
      { id: "m", name: "m" },
      { id: "orch", name: "orch" },
    ]);
    expect(service.get_cached_model_capability("m")).toEqual({ levels: ["DEFAULT", "HIGH"] });
    expect(service.get_cached_model_capability("orch")).toEqual({ levels: ["DEFAULT"] });
    expect(closed_sessions).toEqual(["1"]);
    await vi.runAllTimersAsync();
    expect(closed).toHaveBeenCalledOnce();
    vi.useRealTimers();
    const request = (text: string) =>
      service.complete_one_shot(
        model,
        [
          { role: "system", content: text },
          { role: "user", content: text },
        ],
        new AbortController().signal,
      );
    const both = Promise.all([request("first"), request("second")]);
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(systems).toEqual(["first", "second"]);
    rotate = true; // 已达到轮换条件，但两个生成仍在借用该进程。
    authenticated = false;
    await expect(service.list_models()).rejects.toMatchObject({
      code: "model.auth_required",
    });
    expect(await service.check_status()).toMatchObject({ status: "disconnected" });
    expect(closed).toHaveBeenCalledOnce();
    hold_close = true;
    for (const prompt of prompts.toReversed()) prompt.finish();
    await retiring.promise;
    expect(publish.mock.calls.map(([topic, { snapshot }]) => [topic, snapshot.status])).toEqual([
      [ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, "connected"],
      [ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, "disconnected"],
    ]);
    expect(track_session.mock.calls.flat()).toEqual(["1", "2", "3"]);
    expect(spawn.mock.calls.map(([, isolated]) => isolated)).toEqual([false, false]);
    let disposed = false;
    const disposal = service.dispose().then(() => {
      disposed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);
    closing.resolve();
    await disposal;
    expect((await both).map((answer) => answer.response_result)).toEqual(["first", "second"]);
    expect(closed).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    closing.resolve();
    await service.dispose();
    spawn.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
