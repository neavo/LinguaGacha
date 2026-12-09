import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { CLICommandOptions, CLICommandResources } from "../cli-parser";
import { build_cli_task_input } from "./cli-task-input";

function command(resources: Partial<CLICommandResources> = {}): CLICommandOptions {
  return {
    command: "translate",
    inputPaths: ["input.txt"],
    outputDir: "out",
    sourceLanguage: "JA",
    targetLanguage: "ZH",
    resources: {
      promptPath: null,
      glossaryPath: null,
      preReplacementPath: null,
      postReplacementPath: null,
      textPreservePath: null,
      ...resources,
    },
  };
}

describe("build_cli_task_input", () => {
  it("缺省关闭全部规则，提供资源时正确编译规则与去 BOM 提示词", async () => {
    const empty = await build_cli_task_input(command());
    expect(Object.fromEntries(empty.quality_rules.map((r) => [r.kind, r]))).toEqual({
      glossary: { kind: "glossary", entries: [], enabled: false, mode: null },
      text_preserve: { kind: "text_preserve", entries: [], enabled: null, mode: "off" },
      pre_replacement: { kind: "pre_replacement", entries: [], enabled: false, mode: null },
      post_replacement: { kind: "post_replacement", entries: [], enabled: false, mode: null },
    });
    expect(empty.translation_prompt).toEqual({ text: "", enabled: false });

    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-input-"));
    const write = (name: string, body: string) => {
      const p = path.join(dir.path, name);
      fs.writeFileSync(p, body, "utf-8");
      return p;
    };
    const loaded = await build_cli_task_input(
      command({
        promptPath: write("prompt.txt", "\uFEFF 自定义提示词 \n"),
        glossaryPath: write("glossary.json", JSON.stringify([{ src: "Alice", dst: "爱丽丝" }])),
        preReplacementPath: write("pre.json", JSON.stringify([{ src: "foo", dst: "bar" }])),
        postReplacementPath: write("post.json", JSON.stringify([{ src: "旧", dst: "新" }])),
        textPreservePath: write("preserve.json", JSON.stringify([{ src: "<[^>]+>", regex: true }])),
      }),
    );
    expect(Object.fromEntries(loaded.quality_rules.map((r) => [r.kind, r]))).toMatchObject({
      glossary: { enabled: true, entries: [{ src: "Alice", dst: "爱丽丝" }] },
      text_preserve: { mode: "custom", entries: [{ src: "<[^>]+>", info: "" }] },
      pre_replacement: { enabled: true, entries: [{ src: "foo", dst: "bar" }] },
      post_replacement: { enabled: true, entries: [{ src: "旧", dst: "新" }] },
    });
    expect(loaded.translation_prompt).toEqual({ text: "自定义提示词", enabled: true });
  });

  it("规则资源含非法正则时拒绝构造任务输入", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-input-"));
    const bad = path.join(dir.path, "bad.json");
    fs.writeFileSync(bad, JSON.stringify([{ src: "(", dst: "x", regex: true }]), "utf-8");
    await expect(build_cli_task_input(command({ preReplacementPath: bad }))).rejects.toThrow(
      "Quality rule regex is invalid.",
    );
  });
});
