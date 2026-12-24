import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AgentRunOutput } from "../../shared/agent";
import { default_native_fs } from "../../native/native-fs";
import { read_agent_process_output, watch_agent_process_output } from "./process-output";
import { AGENT_WORKSPACE_RUNTIME_POLICY } from "./workspace/runtime/policy";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-process-output-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

it("额度内解析完整 JSON 和折叠进度，超限按两路预算保留可读头尾", () => {
  fs.writeFileSync(path.join(directory, "obj"), ' {"items":[{"id":1}]}\n');
  fs.writeFileSync(path.join(directory, "arr"), '[{"code":"notice"}]\n');
  expect(read_agent_process_output(directory, "obj", "stdout")).toMatchObject({
    content: { items: [{ id: 1 }] },
  });
  expect(read_agent_process_output(directory, "arr", "stdout")).toMatchObject({
    content: [{ code: "notice" }],
  });

  for (const text of ["123\n", '"{}"\n', 'progress\n{"ok":true}\n']) {
    fs.writeFileSync(path.join(directory, "raw"), text);
    expect(read_agent_process_output(directory, "raw", "stdout")).toMatchObject({ content: text });
  }

  fs.writeFileSync(path.join(directory, "progress"), "10%\r50%\r100%\r\n完成\n");
  expect(read_agent_process_output(directory, "progress", "stderr")).toMatchObject({
    content: "100%\n完成\n",
  });

  const { inlineStdoutBytes, inlineStderrBytes } = AGENT_WORKSPACE_RUNTIME_POLICY;
  const exact = '{"value":true}'.padEnd(inlineStderrBytes, " ");
  fs.writeFileSync(path.join(directory, "exact"), exact);
  expect(read_agent_process_output(directory, "exact", "stderr").content).toEqual({ value: true });

  const read = vi.spyOn(default_native_fs, "read_text_file");
  for (const [stream, limit] of [
    ["stdout", inlineStdoutBytes],
    ["stderr", inlineStderrBytes],
  ] as const) {
    const text = `头部${"字".repeat(limit)}末尾\n`;
    fs.writeFileSync(path.join(directory, stream), text);
    const result = read_agent_process_output(directory, stream, stream);
    expect(result).toMatchObject({ truncated: true, bytes: Buffer.byteLength(text) });
    expect(result.content).toMatch(/^头部字+\n.*\n字+末尾\n$/u);
    expect.assert(typeof result.content === "string");
    const [head, , tail] = result.content.split("\n");
    // 单行中文在两端都只能丢弃不完整的码元，不能整行消失或挤占另一端的预算。
    for (const part of [head, tail])
      expect(Buffer.byteLength(part!)).toBeLessThanOrEqual(limit / 2);
  }
  expect(read).not.toHaveBeenCalled();
});

it("监视日志末尾：截断丢弃残片、折叠回车进度、摘要取增长一路，中止后退出", async () => {
  fs.writeFileSync(
    path.join(directory, "out"),
    `${"进度 10%\r".repeat(2000)}第一行\r\n进度 10%\r进度 100%\n`,
  );
  const outputs: AgentRunOutput[] = [];
  const controller = new AbortController();
  const watching = watch_agent_process_output(
    directory,
    { stdoutPath: "out", stderrPath: "err" },
    (output) => outputs.push(output),
    controller.signal,
  );
  try {
    const stdout = "第一行\n进度 100%\n";
    await vi.waitFor(() => expect(outputs).toEqual([{ stdout, stderr: "", line: "进度 100%" }]));
    fs.writeFileSync(path.join(directory, "err"), "警告\n");
    await vi.waitFor(() =>
      expect(outputs.at(-1)).toEqual({ stdout, stderr: "警告\n", line: "警告" }),
    );
  } finally {
    controller.abort();
    await watching;
  }
});
