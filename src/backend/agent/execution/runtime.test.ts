import { mkdir, utimes, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Supervisor } from "../../../native/supervisor";
import { AgentExecutionRuntime } from "./runtime";

vi.mock("../../../native/supervisor", () => ({
  Supervisor: {
    acquire: vi.fn(async () => ({
      launch: vi.fn(async () => ({ exitCode: 0, signal: null })),
      close: vi.fn(async () => {}),
    })),
  },
}));

it("独立脚本共享一次环境准备，取消一条执行不影响另一条", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-execution-deadline-"));
  const bin = path.join(root.path, "bin");
  await mkdir(bin, { recursive: true });
  const workspace = path.join(root.path, "workspace");
  await mkdir(workspace, { recursive: true });
  const execution = new AgentExecutionRuntime({
    binDirectory: bin,
    agentRuntimeDirectory: path.join(root.path, "runtime"),
    agentNpmCliDirectory: path.join(root.path, "npm"),
    fontsDirectory: path.join(root.path, "fonts"),
    executablePath: process.execPath,
    electronVersion: "45.0.0",
    paths: {
      get_agent_node_root_dir: () => path.join(root.path, "node"),
      get_agent_models_dir: () => path.join(root.path, "models"),
      get_agent_python_root_dir: () => path.join(root.path, "python"),
      get_agent_preparation_lock_path: () => path.join(root.path, "node.lock"),
    },
    proxyResolver: { resolveProxy: async () => "DIRECT" },
  });
  vi.mocked(Supervisor.acquire).mockClear();
  const deadline = new AbortController();
  const other_deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(deadline.signal)
    .mockReturnValueOnce(other_deadline.signal);
  const first_started = Promise.withResolvers<void>();
  const other_completed = Promise.withResolvers<void>();
  let first_proxy = "";
  let second_proxy = "";
  vi.stubEnv("ALL_PROXY", "socks://host-proxy");
  vi.stubEnv("NO_PROXY", "localhost");
  try {
    const pending = execution.with_environment(
      {
        workspacePath: workspace,
        stdoutPath: "deadline.out",
        stderrPath: "deadline.err",
        timeoutMs: 45_000,
      },
      new AbortController().signal,
      async (owner, env, signal) => {
        expect(owner.launch).not.toHaveBeenCalled();
        const path_key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH";
        expect(env[path_key]?.split(path.delimiter)[0]).toBe(bin);
        expect(new URL(env.HTTP_PROXY ?? "").hostname).toBe("127.0.0.1");
        first_proxy = env.HTTP_PROXY ?? "";
        expect(env.HTTPS_PROXY).toBe(env.HTTP_PROXY);
        expect(env.ALL_PROXY).toBeUndefined();
        expect(env.NO_PROXY).toBeUndefined();
        expect(env.ORT_DISABLE_TELEMETRY).toBe("1");
        await writeFile(path.join(workspace, "deadline.out"), "before deadline");
        await writeFile(path.join(workspace, "deadline.err"), "");
        const silent_since = new Date(Date.now() - 120_000); // 两路日志最后一次写入在 120 秒前
        for (const log of ["deadline.out", "deadline.err"])
          await utimes(path.join(workspace, log), silent_since, silent_since);
        first_started.resolve();
        await other_completed.promise;
        deadline.abort(new DOMException("test deadline", "TimeoutError"));
        signal.throwIfAborted();
      },
    );
    const result = pending.catch((error: unknown) => error);
    await Promise.race([
      first_started.promise,
      result.then((error) => {
        throw error;
      }),
    ]);
    const second = await execution.with_environment(
      {
        workspacePath: workspace,
        stdoutPath: "other.out",
        stderrPath: "other.err",
        timeoutMs: 45_000,
      },
      new AbortController().signal,
      async (_owner, env) => {
        second_proxy = env.HTTP_PROXY ?? "";
        return "finished";
      },
    );
    expect(second).toBe("finished");
    expect(second_proxy).toBe(first_proxy); // 同 runtime 内复用同一个长驻本机代理桥
    other_completed.resolve();
    const error = await result;
    expect(error).toMatchObject({
      message: expect.stringMatching(/45 seconds.*120 seconds/u),
      execution: { stdout: { content: "before deadline" }, exitCode: null },
      cause: deadline.signal.reason,
    });
    expect(timeout).toHaveBeenCalledTimes(2);
    const acquired = vi.mocked(Supervisor.acquire);
    expect(acquired.mock.calls.map(([, lock]) => lock)).toEqual([
      path.join(root.path, "node.lock"),
      undefined,
      undefined,
    ]);
    const owners = await Promise.all(acquired.mock.results.map(({ value }) => value));
    expect(owners[0]!.launch).toHaveBeenCalledOnce();
    expect(owners.every((owner) => vi.mocked(owner.close).mock.calls.length === 1)).toBe(true);
  } finally {
    other_completed.resolve();
    vi.unstubAllEnvs();
    timeout.mockRestore();
    await execution.close();
  }
});
