import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLIUsageError, parse_cli_args } from "./cli-parser";

describe("parse_cli_args", () => {
  it("`translate` 默认交付到输入的父目录", () => {
    expect(parse_cli_args(["translate", "--input", "./books/manga", "-t", "zh-hant"])).toEqual({
      command: "translate",
      inputPath: path.resolve("books/manga"),
      outputDir: path.resolve("books"),
      targetLanguage: "ZH-HANT",
      configPath: null,
    });
  });

  it("`run` 保留提示词原文和路径中的等号，省略输出目录时使用当前目录", () => {
    expect(
      parse_cli_args([
        "run",
        "-p=- 仅提取术语",
        "--target-language",
        "zh",
        "-o",
        "./out",
        "-c=./ci=config.json",
      ]),
    ).toEqual({
      command: "run",
      prompt: "- 仅提取术语",
      outputDir: path.resolve("out"),
      targetLanguage: "ZH",
      configPath: path.resolve("ci=config.json"),
    });

    const prompt = "  分析项目\n保留换行  ";
    expect(parse_cli_args(["run", "--prompt", prompt, "-t", "EN"])).toMatchObject({
      command: "run",
      prompt,
      outputDir: process.cwd(),
    });
  });

  it("子命令帮助无需传入任务参数", () => {
    expect(parse_cli_args(["translate", "-h"])).toEqual({ command: "help" });
    expect(parse_cli_args(["run", "--help"])).toEqual({ command: "help" });
  });

  it.each([
    ["未知子命令", ["unknown", "-p", "hi", "-t", "ZH"]],
    ["`translate` 缺少 `-i`", ["translate", "-t", "ZH"]],
    ["额外位置参数", ["translate", "-i", "a", "-t", "ZH", "b"]],
    ["`translate` 传入 `-s`", ["translate", "-i", "a", "-s", "JA", "-t", "ZH"]],
    ["`translate` 传入 `-p`", ["translate", "-i", "a", "-p", "hi", "-t", "ZH"]],
    ["`run` 缺少 `-p`", ["run", "-t", "ZH"]],
    ["`run` 传入 `-i`", ["run", "-i", "a", "-p", "hi", "-t", "ZH"]],
    ["`run` 的空白提示词", ["run", "-p", "   ", "-t", "ZH"]],
    ["缺少目标语言", ["translate", "-i", "a"]],
    ["目标语言为 `ALL`", ["run", "-p", "hi", "-t", "ALL"]],
    ["选项缺值", ["translate", "-i", "a", "-t", "ZH", "-o"]],
    ["空配置路径", ["translate", "-i", "a", "-t", "ZH", "--config="]],
  ] as const)("拒绝%s", (_name, args) => {
    expect(() => parse_cli_args(args)).toThrow(CLIUsageError);
  });
});
