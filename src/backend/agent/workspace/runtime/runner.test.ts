import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { default_native_fs } from "../../../../native/native-fs";
import type { Supervisor } from "../../../../native/supervisor";
import { AppError } from "../../../../shared/error";
import type { AgentExecutionRuntime } from "../../execution/runtime";

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock("node:child_process", () => ({ fork }));

import { AgentWorkspaceRunner, type AgentWorkspaceRunRequest } from "./runner";

let directory = "";
let request: AgentWorkspaceRunRequest;
let handles: FileHandle[] = [];
let settle: Supervisor["settle"];
let attach: Supervisor["attach"];
let stop: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fork.mockReset();
  settle = async () => ({ exitCode: 0, signal: null });
  attach = async () => {};
  stop = vi.fn();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-runner-"));
  const workspacePath = path.join(directory, "workspace");
  fs.mkdirSync(path.join(workspacePath, "work/runs"), { recursive: true });
  request = {
    workspacePath,
    scriptPath: "work/runs/test.mjs",
    stdoutPath: "work/runs/test.stdout.log",
    stderrPath: "work/runs/test.stderr.log",
    timeoutMs: 60_000,
  };
  handles = [];
  const open = default_native_fs.open_file.bind(default_native_fs);
  vi.spyOn(default_native_fs, "open_file").mockImplementation(async (file, flags) => {
    const handle = await open(file, flags);
    handles.push(handle);
    return handle;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("AgentWorkspaceRunner", () => {
  it("启动传递模块根、建立日志，正常/非零退出与打开失败均释放文件句柄", async () => {
    const { child, result } = await start_run();
    const real = default_native_fs.real_path(directory);
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "start",
        agentRuntimeDirectory: real,
        moduleRoots: expect.arrayContaining([
          pathToFileURL(path.join(real, "workspace") + path.sep).href,
          pathToFileURL(path.join(real, "user-skills") + path.sep).href,
        ]),
      }),
      expect.any(Function),
    );
    child.emit("close", 0);
    await expect(result).resolves.toMatchObject({
      exitCode: 0,
      stdout: { bytes: 0 },
      stderr: { bytes: 0 },
    });
    expect(handles.map((h) => h.fd)).toEqual([-1, -1]);

    handles = [];
    const failed = await start_run();
    failed.child.write_stdout("failed output");
    failed.child.emit("close", 1);
    await expect(failed.result).rejects.toMatchObject({
      execution: { exitCode: 1, stdout: { content: "failed output" } },
    });
    expect(handles.map((h) => h.fd)).toEqual([-1, -1]);

    handles = [];
    fork.mockClear();
    vi.mocked(default_native_fs.open_file)
      .mockImplementationOnce(async (file) => {
        const h = await fs.promises.open(file, "w");
        handles.push(h);
        return h;
      })
      .mockRejectedValueOnce(new Error("unavailable"));
    await expect(build_runner().run(request, new AbortController().signal)).rejects.toThrow(
      "unavailable",
    );
    expect(fork).not.toHaveBeenCalled();
    expect(handles[0]?.fd).toBe(-1);
  });

  it("宿主 IPC 支持并发、取消丢弃迟到响应、透传 AppError 并拒绝非法请求", async () => {
    let pending_sig: AbortSignal | undefined;
    const font = { family: "KaiTi", styles: ["Regular"], fullNames: ["楷体"] };
    let finish_pending: (v: (typeof font)[]) => void = () => undefined;
    let calls = 0;
    const print_host = vi.fn(async () => ({ path: "work/result.pdf" }));
    const fonts_host = vi.fn(async (signal: AbortSignal) => {
      if (++calls === 1) return [font];
      if (calls === 2)
        throw new AppError("data.revision_conflict", {
          message: "changed",
          public_details: { expected_revision: 2 },
        });
      pending_sig = signal;
      return await new Promise<(typeof font)[]>((r) => {
        finish_pending = r;
      });
    });
    request = {
      ...request,
      printPDF: print_host,
      listImageTextFonts: fonts_host,
    };
    const { child, result } = await start_run();
    child.emit("message", { type: "request", id: 1, request: { kind: "list_image_text_fonts" } });
    child.emit("message", { type: "request", id: 2, request: { kind: "list_image_text_fonts" } });
    child.emit("message", {
      type: "request",
      id: 3,
      request: { kind: "export_pdf", file_path: "a.pdf" },
    });
    child.emit("message", { type: "request", id: 4, request: { kind: "list_image_text_fonts" } });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(4));
    expect(child.send).toHaveBeenCalledWith(
      { type: "response", id: 1, result: { ok: true, value: [font] } },
      expect.any(Function),
    );
    expect(child.send).toHaveBeenCalledWith(
      {
        type: "response",
        id: 2,
        result: {
          ok: false,
          error: {
            code: "data.revision_conflict",
            message: "changed",
            public_details: { expected_revision: 2 },
          },
        },
      },
      expect.any(Function),
    );
    expect(child.send).toHaveBeenCalledWith(
      {
        type: "response",
        id: 3,
        result: {
          ok: false,
          error: { code: "runtime.internal_invariant", message: expect.any(String) },
        },
      },
      expect.any(Function),
    );
    expect(print_host).not.toHaveBeenCalled();
    expect(fonts_host).toHaveBeenCalledTimes(3);

    child.emit("message", { type: "cancel", id: 4 });
    expect(pending_sig?.aborted).toBe(true);
    finish_pending([font]);
    child.emit("close", 0);
    await result;
    expect(child.send).toHaveBeenCalledTimes(4);
  });

  it("进程退出或监管失败均等待在途宿主请求收尾，运行期与登记期取消经监管器回收", async () => {
    // 1. 进程退出等待 PDF 宿主收尾且不发送迟到结果。
    let host_sig: AbortSignal | undefined;
    const finish_pdf = Promise.withResolvers<void>();
    request = {
      ...request,
      printPDF: async (_r, s) => {
        host_sig = s;
        await finish_pdf.promise;
        return { path: "work/r.pdf" };
      },
    };
    const r1 = await start_run();
    r1.child.emit("message", {
      type: "request",
      id: 1,
      request: { kind: "print_pdf", html: "<p/>" },
    });
    let settled = false;
    void r1.result.then(() => {
      settled = true;
    });
    r1.child.emit("close", 0);
    expect(host_sig?.aborted).toBe(true);
    await Promise.resolve();
    expect(settled).toBe(false);
    finish_pdf.resolve();
    await r1.result;
    expect(r1.child.send).toHaveBeenCalledTimes(1);

    // 2. 监管失败等待在途请求结算并关闭句柄。
    handles = [];
    const sup = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
    settle = () => sup.promise;
    const op = Promise.withResolvers<{ family: string; styles: string[]; fullNames: string[] }[]>();
    const started = Promise.withResolvers<void>();
    request = {
      ...request,
      listImageTextFonts: async () => {
        started.resolve();
        return await op.promise;
      },
    };
    const r2 = await start_run();
    r2.child.emit("message", {
      type: "request",
      id: 1,
      request: { kind: "list_image_text_fonts" },
    });
    await started.promise;
    let settled2 = false;
    const failure = new Error("supervisor gone");
    const out2 = r2.result.catch((e: unknown) => {
      settled2 = true;
      return e;
    });
    sup.reject(failure);
    r2.child.emit("close", 1);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled2).toBe(false);
    op.resolve([]);
    expect(await out2).toBe(failure);
    expect(handles.map((h) => h.fd)).toEqual([-1, -1]);

    // 3. 登记期取消不发送 start，经监管器回收并保留停止原因。
    handles = [];
    stop.mockClear();
    const reg = Promise.withResolvers<void>();
    const settling = Promise.withResolvers<void>();
    attach = () => reg.promise;
    settle = async (sig) => {
      settling.resolve();
      sig.throwIfAborted();
      return { exitCode: 0, signal: null };
    };
    const c = new AbortController();
    const stopped = new Error("stop registering");
    const r3 = await start_run(c.signal);
    const out3 = r3.result.catch((e: unknown) => e);
    c.abort(stopped);
    reg.resolve();
    await settling.promise;
    r3.child.emit("close", null, "SIGKILL");
    expect(await out3).toBe(stopped);
    expect(r3.child.kill).not.toHaveBeenCalled();
    expect(r3.child.send).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(handles.map((h) => h.fd)).toEqual([-1, -1]);
  });

  it("宿主 IPC 将文件系统 errno 归为公开文件错误，非文件异常保持内部故障", async () => {
    request = {
      ...request,
      emitImage: async (code) => {
        throw Object.assign(new Error(code), {
          code,
          syscall: code === "ECONNREFUSED" ? "connect" : "stat",
        });
      },
    };
    const { child, result } = await start_run();
    const cases = [
      ["ENOENT", "file.not_found"],
      ["EACCES", "file.io_failed"],
      ["ECONNREFUSED", "runtime.internal_invariant"],
    ] as const;
    for (const [id, [errno]] of cases.entries())
      child.emit("message", {
        type: "request",
        id: id + 1,
        request: { kind: "emit_image", path: errno },
      });
    await vi.waitFor(() => {
      for (const [id, [message, code]] of cases.entries())
        expect(child.send).toHaveBeenCalledWith(
          { type: "response", id: id + 1, result: { ok: false, error: { code, message } } },
          expect.any(Function),
        );
    });
    child.emit("close", 0);
    await expect(result).resolves.toMatchObject({ exitCode: 0 });
  });

  it("子进程提前退出导致并发迟到回包触发 EPIPE 时，保留真实脚本退出结果且不触发宿主终止", async () => {
    const second = Promise.withResolvers<void>();
    request = {
      ...request,
      emitImage: async (target) => {
        if (target === "second") await second.promise;
        throw Object.assign(new Error(`missing ${target}`), { code: "ENOENT", syscall: "stat" });
      },
    };
    const { child, result } = await start_run();
    child.send.mockImplementation((raw: unknown, cb: (e: Error | null) => void) => {
      const msg = raw as { type?: string; id?: number };
      if (msg.type === "response" && msg.id === 2) {
        cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" }));
        return;
      }
      cb(null);
    });
    child.emit("message", {
      type: "request",
      id: 1,
      request: { kind: "emit_image", path: "first" },
    });
    child.emit("message", {
      type: "request",
      id: 2,
      request: { kind: "emit_image", path: "second" },
    });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2));
    child.write_stdout("ENOENT: missing first");
    second.resolve();
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(3));
    child.emit("close", 1);
    await expect(result).rejects.toMatchObject({
      execution: { exitCode: 1, stdout: { content: "ENOENT: missing first" } },
    });
    expect(stop).not.toHaveBeenCalled();
  });

  it("系统设定 IPC 仅在注入主代理端口时放行，受限无端口与非法载荷均拒绝", async () => {
    const read = vi.fn((id: "personality" | "instruction") => `current:${id}`);
    const write = vi.fn(async () => undefined);
    request = { ...request, systemSkills: { read, write } };
    const main = await start_run();
    const sent = [
      { id: 1, request: { kind: "read_system_skill", id: "personality" } },
      { id: 2, request: { kind: "write_system_skill", id: "instruction", content: "规则" } },
      { id: 3, request: { kind: "write_system_skill", id: "personality", content: 123 } },
    ];
    for (const message of sent) main.child.emit("message", { type: "request", ...message });
    await vi.waitFor(() => expect(main.child.send).toHaveBeenCalledTimes(4));
    expect(main.child.send.mock.calls.slice(1).map(([msg]) => msg)).toEqual(
      expect.arrayContaining([
        { type: "response", id: 1, result: { ok: true, value: "current:personality" } },
        { type: "response", id: 2, result: { ok: true, value: null } },
        {
          type: "response",
          id: 3,
          result: {
            ok: false,
            error: { code: "runtime.internal_invariant", message: expect.any(String) },
          },
        },
      ]),
    );
    expect(write).toHaveBeenCalledExactlyOnceWith("instruction", "规则");
    main.child.emit("close", 0);
    await main.result;

    // 受限子代理不注入 systemSkills 端口，IPC 请求全部被父进程拒绝。
    const { systemSkills: _omitted, ...base_request } = request;
    request = { ...base_request, workDirectory: path.join(directory, "sub") };
    const sub = await start_run();
    sub.child.emit("message", {
      type: "request",
      id: 1,
      request: { kind: "read_system_skill", id: "personality" },
    });
    await vi.waitFor(() => expect(sub.child.send).toHaveBeenCalledTimes(2));
    expect(sub.child.send.mock.calls[1]?.[0]).toMatchObject({
      type: "response",
      id: 1,
      result: { ok: false, error: { code: "runtime.internal_invariant" } },
    });
    sub.child.emit("close", 0);
    await sub.result;
  });
});

async function start_run(signal = new AbortController().signal) {
  let child!: ReturnType<typeof fake_process>;
  const ready = Promise.withResolvers<void>();
  fork.mockImplementationOnce((_f, _a, opts) => {
    child = fake_process(opts.stdio[1] as number);
    ready.resolve();
    return child;
  });
  const result = build_runner().run(request, signal);
  await Promise.race([ready.promise, result]);
  return { child, result };
}

function fake_process(stdout: number) {
  return Object.assign(new EventEmitter(), {
    connected: true,
    pid: 123,
    write_stdout: (text: string) => fs.writeSync(stdout, text),
    send: vi.fn((_m: unknown, cb: (e: Error | null) => void) => cb(null)),
    kill: vi.fn(() => true),
  });
}

function build_runner() {
  const owner = {
    attach: (...a: Parameters<Supervisor["attach"]>) => attach(...a),
    settle: (...a: Parameters<Supervisor["settle"]>) => settle(...a),
    stop,
  } as unknown as Supervisor;
  const with_environment: AgentExecutionRuntime["with_environment"] = async (
    _r,
    signal,
    action,
  ) => {
    signal.throwIfAborted();
    return await action(owner, process.env, signal);
  };
  return new AgentWorkspaceRunner({
    execution: {
      nodeRoot: directory,
      modelsDirectory: path.join(directory, "models"),
      fontsDirectory: path.join(directory, "fonts"),
      binDirectory: directory,
      agentRuntimeDirectory: directory,
      agentNpmCliDirectory: directory,
      nodeExecutable: process.execPath,
      uv: { pythonRoot: directory, uvExecutable: process.execPath },
      with_environment,
    } as AgentExecutionRuntime,
    paths: {
      get_agent_user_skill_dir: () => path.join(directory, "user-skills"),
      get_agent_builtin_skill_dir: () => path.join(directory, "builtin-skills"),
    },
  });
}
