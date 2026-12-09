import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";

import { format_console_log } from "./log-console-formatter";

describe("format_console_log", () => {
  const created_at = new Date(2012, 11, 12, 12, 12, 12);
  const info_prefix = "\x1b[2m\x1b[36m[12:12:12]\x1b[39m\x1b[22m  \x1b[36mINFO   \x1b[39m  ";
  const format = (content: string, opts?: Parameters<typeof format_console_log>[2]) =>
    format_console_log({ level: "info", content }, created_at, opts);

  it("按 Rich 风格高亮关键字、数字、URL 与版本号，且不重复处理已有 ANSI", () => {
    expect(format("控制台消息")).toBe(`${info_prefix}控制台消息\n\n`);
    expect(format("def run(value: 42) -> True")).toBe(
      `${info_prefix}\x1b[36mdef\x1b[39m run(value\x1b[35m:\x1b[39m \x1b[94m42\x1b[39m) \x1b[35m->\x1b[39m \x1b[32m\x1b[3mTrue\x1b[23m\x1b[39m\n\n`,
    );
    expect(format("API - http://127.0.0.1:65425")).toBe(
      `${info_prefix}API - \x1b[94mhttp://127.0.0.1:65425\x1b[39m\n\n`,
    );
    expect(format("LinguaGacha v0.99.4 …")).toBe(
      `${info_prefix}LinguaGacha \x1b[94mv0.99.4\x1b[39m …\n\n`,
    );
    expect(format("\x1b[31m已有颜色\x1b[0m")).toBe(`${info_prefix}\x1b[31m已有颜色\x1b[0m\n\n`);
  });

  it("对齐多行与按列宽宽字符折行，并控制组间空行与翻译结果格式", () => {
    expect(format("任务提示词：\nfixture-prompt")).toBe(
      `${info_prefix}任务提示词：\n                     fixture-prompt\n\n`,
    );
    expect(format("abcdefghijkl", { columns: 31 })).toBe(
      `${info_prefix}abcdefghij\n                     kl\n\n`,
    );
    expect(format("测试v0.99.4完成", { columns: 32 })).toBe(
      `${info_prefix}测试\x1b[94mv0.99.4\x1b[39m\n                     完成\n\n`,
    );
    expect(format("供应商", { group_end: false }).endsWith("\n\n")).toBe(false);
    expect(format("模型").endsWith("\n\n")).toBe(true);

    const result = format_console_log(
      {
        level: "info",
        content: {
          kind: "translation_result",
          started_at: "",
          ended_at: "",
          summary: ["全部成功\n用量"],
          sections: [],
          pairs: [{ src: "hello", dst: "你好" }],
        },
      },
      created_at,
    );
    expect(result).toContain("全部成功\n                     用量");
    expect(stripVTControlCharacters(result).endsWith("DST: 你好\n\n")).toBe(true);
  });
});
