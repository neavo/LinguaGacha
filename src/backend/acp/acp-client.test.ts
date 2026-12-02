import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AcpClient } from "./acp-client";
import type { AcpProcess } from "./acp-process";

function connect() {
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
  const client = new AcpClient(process, () => {});
  return { stdin, stdout, stderr, exit: exit.resolve, close: process.close, client };
}

it("CLI 回退到原生工具时拒绝授权，仅为产品桥接工具选择单次许可", () => {
  const { stdin, stdout } = connect();
  const outcomes = [];
  for (const name of ["write_file", "mcp_lg-bridge_workspace"]) {
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: { toolCall: { name }, options: [{ kind: "allow_once", optionId: "once" }] },
      }) + "\n",
    );
    outcomes.push(JSON.parse(stdin.read().toString()).result.outcome);
  }
  expect(outcomes).toEqual([{ outcome: "cancelled" }, { outcome: "selected", optionId: "once" }]);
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

it("退出保留末行诊断并脱敏，普通数字不会提前取消生成", async () => {
  const { client, stderr, exit, stdin } = connect();
  const prompt = client.prompt("session", [], new AbortController().signal, () => {});
  stdin.read();
  stderr.write("elapsed 14291 ms retry 20 s\nAuthorization: Bearer");
  stderr.write(" fixture-secret");
  expect(stdin.read()).toBe(null); // 误报限流会在这里写出 session/cancel。
  exit();
  await expect(prompt).rejects.toMatchObject({
    diagnostic_context: { stderr: "elapsed 14291 ms retry 20 s\nAuthorization: Bearer [redacted]" },
  });
});
