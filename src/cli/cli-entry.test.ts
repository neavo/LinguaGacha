import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackendWorkerExecution } from "../backend/worker/worker-execution";
import { build_cli_help } from "./cli-output";

const run_cli_command_mock = vi.hoisted(() => vi.fn());
vi.mock("./cli-runner", () => ({ run_cli_command: run_cli_command_mock }));

import { run_cli_entry } from "./cli-entry";

const EXEC: BackendWorkerExecution = { kind: "in_process" };
const TRANSLATE_ARGV = [
  "translate",
  "--input",
  "script.txt",
  "--output-dir",
  "out",
  "--source-language",
  "JA",
  "--target-language",
  "ZH",
];

afterEach(() => {
  vi.restoreAllMocks();
  run_cli_command_mock.mockReset();
});

function capture(stream: NodeJS.WriteStream): string[] {
  const out: string[] = [];
  vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
    return true;
  });
  return out;
}

describe("run_cli_entry", () => {
  it("--help 与 --version 在代理无效时直接成功退出且不启动运行器", async () => {
    vi.stubEnv("LG_PROXY", "invalid-proxy");
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-entry-"));
    fs.writeFileSync(path.join(temp_root.path, "version.txt"), "1.2.3\n", "utf-8");
    const stdout = capture(process.stdout);

    expect(await run_cli_entry(["--help"], temp_root.path, EXEC)).toBe(0);
    stdout.length = 0;
    expect(await run_cli_entry(["--version"], temp_root.path, EXEC)).toBe(0);
    expect(stdout).toEqual(["1.2.3\n"]);
    expect(run_cli_command_mock).not.toHaveBeenCalled();
  });

  it("命令成功返回 0，参数错误返回 2 附帮助，运行失败返回 1 写 stderr", async () => {
    const stdout = capture(process.stdout);
    const stderr = capture(process.stderr);

    run_cli_command_mock.mockResolvedValueOnce(undefined);
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(0);
    expect(stdout).toEqual([]);

    expect(await run_cli_entry(["translate"], "E:/App", EXEC)).toBe(2);
    expect(stderr.join("")).toContain("--input");
    expect(stderr.join("")).toContain(build_cli_help());

    stderr.length = 0;
    run_cli_command_mock.mockRejectedValueOnce(new Error("job failed"));
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(1);
    expect(stderr).toEqual(["job failed\n"]);
  });
});
