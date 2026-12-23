import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackendWorkerExecution } from "../backend/worker/worker-execution";

const run_cli_command_mock = vi.hoisted(() => vi.fn());
vi.mock("./cli-runner", () => ({ run_cli_command: run_cli_command_mock }));

import { run_cli_entry } from "./cli-entry";

const EXEC: BackendWorkerExecution = { kind: "in_process" };
const TRANSLATE_ARGV = ["translate", "-i", "script.txt", "-t", "ZH", "-o", "out"];

afterEach(() => run_cli_command_mock.mockReset());

/** 捕获独立通道，确认任务事件与启动错误不会混写。 */
function capture(stream: NodeJS.WriteStream): string[] {
  const out: string[] = [];
  vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
    return true;
  });
  return out;
}

describe("run_cli_entry", () => {
  it("`--help` 和 `--version` 直接写入 `stdout`，无需启动运行器", async () => {
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-entry-"));
    fs.writeFileSync(path.join(temp_root.path, "version.txt"), "1.2.3\n", "utf-8");
    const stdout = capture(process.stdout);

    expect(await run_cli_entry(["--help"], temp_root.path, EXEC)).toBe(0);
    expect(stdout.length).toBeGreaterThan(0);
    stdout.length = 0;
    expect(await run_cli_entry(["--version"], temp_root.path, EXEC)).toBe(0);
    expect(stdout).toEqual(["1.2.3\n"]);
    expect(run_cli_command_mock).not.toHaveBeenCalled();
  });

  it("保留任务退出码，入口只将用法和启动错误写入 `stderr`", async () => {
    const stdout = capture(process.stdout);
    const stderr = capture(process.stderr);

    run_cli_command_mock.mockResolvedValueOnce(0);
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(0);

    expect(await run_cli_entry(["translate"], "E:/App", EXEC)).toBe(2);
    expect(stderr.length).toBeGreaterThan(0);

    stderr.length = 0;
    run_cli_command_mock.mockResolvedValueOnce(1);
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(1);
    expect(stderr).toEqual([]);
    run_cli_command_mock.mockRejectedValueOnce(new Error("startup failed"));
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(1);
    expect(stderr).toEqual(["startup failed\n"]);
    expect(stdout).toEqual([]);
  });
});
