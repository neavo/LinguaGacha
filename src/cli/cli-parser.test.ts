import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLIUsageError, parse_cli_args } from "./cli-parser";

describe("parse_cli_args", () => {
  it("省略可选项时按单个输入解析目录，关闭源语言预过滤", () => {
    expect(parse_cli_args(["translate", "./manga", "-t", "zh-hant"])).toEqual({
      kind: "command",
      command: {
        inputPath: path.resolve("manga"),
        outputDir: path.resolve("."),
        sourceLanguage: "ALL",
        targetLanguage: "ZH-HANT",
        configPath: null,
      },
    });
  });

  it("同时接受长短选项和等号，保留分隔符后的特殊文件名", () => {
    expect(
      parse_cli_args([
        "translate",
        "--source-language=ja",
        "--target-language",
        "zh",
        "-o",
        "./out",
        "-c=./ci=config.json",
        "--",
        "--help",
      ]),
    ).toEqual({
      kind: "command",
      command: {
        inputPath: path.resolve("--help"),
        outputDir: path.resolve("out"),
        sourceLanguage: "JA",
        targetLanguage: "ZH",
        configPath: path.resolve("ci=config.json"),
      },
    });
  });

  it.each([
    ["缺少输入", ["-t", "ZH"]],
    ["多路径", ["a", "b", "-t", "ZH"]],
    ["缺少目标语言", ["a"]],
    ["目标语言为 ALL", ["a", "-t", "ALL"]],
    ["不支持的源语言", ["a", "-t", "ZH", "-s", "ZH-HANT"]],
    ["选项缺值", ["a", "-t", "-o", "out"]],
    ["空配置路径", ["a", "-t", "ZH", "--config="]],
    ["未知选项", ["a", "-t", "ZH", "--bad"]],
  ] as const)("拒绝%s", (_name, args) => {
    expect(() => parse_cli_args(["translate", ...args])).toThrow(CLIUsageError);
  });
});
