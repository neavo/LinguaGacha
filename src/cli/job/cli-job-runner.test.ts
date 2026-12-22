import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CLIJob } from "./cli-job-runner";

afterEach(() => vi.restoreAllMocks());

it("在创建输出目录前排除缺失来源和非目录目标，游戏入口提前提醒备份", () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-preflight-"));
  const file = path.join(root.path, "source.txt");
  const outputDir = path.join(root.path, "out");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const command = {
    inputPath: file,
    outputDir,
    sourceLanguage: "ALL",
    targetLanguage: "ZH",
    configPath: null,
  } as const;
  expect(() => new CLIJob(command)).toThrow();
  fs.writeFileSync(file, "source");
  expect(() => new CLIJob({ ...command, outputDir: file })).toThrow();
  new CLIJob(command);
  expect(stderr).not.toHaveBeenCalled();
  new CLIJob({ ...command, inputPath: root.path });
  const executable = path.join(root.path, "game.exe");
  fs.writeFileSync(executable, "");
  new CLIJob({ ...command, inputPath: executable });
  expect(stderr).toHaveBeenCalledTimes(2);
  expect(fs.existsSync(outputDir)).toBe(false);
});
