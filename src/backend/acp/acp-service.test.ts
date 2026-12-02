import { PassThrough } from "node:stream";
import * as acp_process from "./acp-process";
import { read_model_request_snapshot } from "../llm/llm-request";
import { ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC } from "../../shared/model-auth";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { AcpService } from "./acp-service";

it("模型探测缺少本机 CLI 时返回安装引导", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
  const service = new AcpService(
    () => root,
    () => "test",
    { resolveProxy: async () => "DIRECT" },
  );
  vi.stubEnv("PATH", root);
  try {
    await expect(service.list_models()).rejects.toMatchObject({
      code: "model.provider_failed",
      diagnostic_context: { reason: "acp_binary_not_found", retryable: false },
    });
    expect(await service.check_status(false)).toMatchObject({ status: "missing", revision: 1 });
  } finally {
    vi.unstubAllEnvs();
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("并发生成按会话交付，重检切换进程后仍让在途生成正常收尾", async () => {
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
  const closed = vi.fn();
  const closing = Promise.withResolvers<void>();
  let blocked_close = false;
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
          agentInfo: { version: "1.5.22" },
          agentCapabilities: {
            sessionCapabilities: { close: true },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        });
      else if (method === "session/new") {
        if (!authenticated) {
          send({ id, error: { code: -32000, message: "Sign in required" } });
          return;
        }
        if (params._meta) systems.push(params._meta.antigravity.systemPrompt.append);
        result({
          sessionId: String(++sequence),
          _meta: { antigravity: { tier: { name: "Pro" } } },
          configOptions: [
            { id: "model", currentValue: "m", options: [{ value: "m" }] },
            { id: "thought_level", currentValue: "high", options: [{ value: "high" }] },
          ],
        });
      } else if (method === "session/prompt") {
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
            result({ stopReason: "end_turn" });
          },
        });
      } else if (method === "session/close") result({});
      else throw new Error("Unexpected RPC: " + method);
    });
    return {
      track_session,
      cwd: root,
      child: { stdin, stdout, stderr: new PassThrough() },
      exited: exited.promise,
      close: async () => {
        if (!stdout.destroyed) {
          if (blocked_close) await closing.promise;
          stdout.destroy();
          closed();
          exited.resolve();
        }
      },
    };
  });
  try {
    expect(await service.list_models()).toEqual([{ id: "m", name: "m" }]);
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
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[1]).toBe(false);
    authenticated = false;
    expect(await service.check_status(true)).toMatchObject({
      status: "disconnected",
      version: "1.5.22",
      tier: null,
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(closed).not.toHaveBeenCalled();
    for (const prompt of prompts.toReversed()) prompt.finish();
    expect((await both).map((answer) => answer.response_result)).toEqual(["first", "second"]);
    expect(closed).toHaveBeenCalledOnce();
    expect(
      publish.mock.calls.map(([topic, { snapshot }]) => [topic, snapshot.status, snapshot.tier]),
    ).toEqual([
      [ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, "connected", "Pro"],
      [ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, "checking", "Pro"],
      [ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, "disconnected", null],
    ]);
    expect(track_session.mock.calls.flat()).toEqual(["1", "2", "3"]);
    blocked_close = true;
    authenticated = true;
    expect(await service.check_status(true)).toMatchObject({ status: "connected" });
    expect(spawn).toHaveBeenCalledTimes(3);
    blocked_close = false;
    let disposed = false;
    const disposal = service.dispose().then(() => {
      disposed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);
    closing.resolve();
    await disposal;
    expect(closed).toHaveBeenCalledTimes(3);
  } finally {
    closing.resolve();
    await service.dispose();
    spawn.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
