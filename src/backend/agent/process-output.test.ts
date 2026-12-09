import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { default_native_fs } from "../../native/native-fs";
import {
  read_agent_process_output,
  watch_agent_process_output,
  type AgentProcessOutputTail,
} from "./process-output";
import { AGENT_WORKSPACE_RUNTIME_POLICY } from "./workspace/runtime/policy";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-process-output-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

it("结构化解析完整 JSON 对象/数组，保留标量与混合原文，超限文件不读入内存", () => {
  fs.writeFileSync(path.join(directory, "obj"), ' {"items":[{"id":1}]}\n');
  fs.writeFileSync(path.join(directory, "arr"), '[{"code":"notice"}]\n');
  expect(read_agent_process_output(directory, "obj")).toMatchObject({
    content: { items: [{ id: 1 }] },
  });
  expect(read_agent_process_output(directory, "arr")).toMatchObject({
    content: [{ code: "notice" }],
  });

  for (const text of ["123\n", '"{}"\n', 'progress\n{"ok":true}\n']) {
    fs.writeFileSync(path.join(directory, "raw"), text);
    expect(read_agent_process_output(directory, "raw")).toMatchObject({ content: text });
  }

  const exact = '{"value":true}'.padEnd(AGENT_WORKSPACE_RUNTIME_POLICY.inlineOutputBytes, " ");
  const large = `${exact}末尾`;
  fs.writeFileSync(path.join(directory, "out"), large);
  fs.writeFileSync(path.join(directory, "err"), exact);
  const read = vi.spyOn(default_native_fs, "read_text_file");
  expect(read_agent_process_output(directory, "out")).toEqual({
    path: "out",
    bytes: Buffer.byteLength(large),
    message: expect.any(String),
  });
  expect(read).not.toHaveBeenCalledWith(path.join(directory, "out"));
  expect(read_agent_process_output(directory, "err")).toEqual({
    path: "err",
    bytes: Buffer.byteLength(exact),
    content: { value: true },
  });
});

it("监视日志末尾：截断丢弃残片、折叠回车进度、摘要取增长一路，中止后退出", async () => {
  fs.writeFileSync(
    path.join(directory, "out"),
    `${"进度 10%\r".repeat(2000)}第一行\r\n进度 10%\r进度 100%\n`,
  );
  const outputs: AgentProcessOutputTail[] = [];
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
