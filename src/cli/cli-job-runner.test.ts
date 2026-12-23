import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CLIJob } from "./cli-job-runner";

it("启动前拒绝缺失的来源和两种命令的非目录目标，不为无效请求提醒备份", () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-preflight-"));
  const file = path.join(root.path, "source.txt");
  const options = {
    outputDir: path.join(root.path, "out"),
    targetLanguage: "ZH",
    configPath: null,
  } as const;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  expect(() => new CLIJob({ ...options, command: "translate", inputPath: file })).toThrow();
  fs.writeFileSync(file, "source");
  expect(
    () => new CLIJob({ ...options, command: "translate", inputPath: root.path, outputDir: file }),
  ).toThrow();
  expect(
    () => new CLIJob({ ...options, command: "run", prompt: "分析", outputDir: file }),
  ).toThrow();
  expect(stderr).not.toHaveBeenCalled();
  expect(fs.existsSync(options.outputDir)).toBe(false);
});

it("只有 `translate` 接收目录或可执行文件时才提醒备份", () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-backup-"));
  const options = { outputDir: root.path, targetLanguage: "ZH", configPath: null } as const;
  const file = path.join(root.path, "source.txt");
  const executable = path.join(root.path, "game.exe");
  fs.writeFileSync(file, "source");
  fs.writeFileSync(executable, "");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  new CLIJob({ ...options, command: "run", prompt: root.path });
  new CLIJob({ ...options, command: "translate", inputPath: file });
  expect(stderr).not.toHaveBeenCalled();
  new CLIJob({ ...options, command: "translate", inputPath: root.path });
  new CLIJob({ ...options, command: "translate", inputPath: executable });
  expect(stderr).toHaveBeenCalledTimes(2);
});
