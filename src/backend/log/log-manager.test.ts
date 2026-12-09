import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { LogContent } from "../../shared/log";
import { LogManager } from "./log-manager";

describe("LogManager", () => {
  it("统一控制台组空行、结构化克隆隔离与可读错误输出", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-manager-"));
    const console_lines: string[] = [];
    const manager = new LogManager({
      logDir: dir.path,
      consoleWriter: (t) => console_lines.push(t),
    });
    try {
      manager.info("start", { console_group_end: false });
      manager.info("end");
      expect(console_lines[0]!.endsWith("\n\n")).toBe(false);
      expect(console_lines[1]!.endsWith("\n\n")).toBe(true);

      const content: LogContent = {
        kind: "translation_result",
        started_at: "2026-09-13T00:00:00.000Z",
        ended_at: "2026-09-13T00:00:01.000Z",
        summary: ["任务完成"],
        sections: [],
        pairs: [{ src: "原文", dst: "译文" }],
      };
      manager.append({ level: "info", content, source: "engine" });
      content.pairs[0]!.dst = "污染";

      const body = "译文生成失败 …\n原始原因";
      manager.error({ kind: "text", text: body }, { error: new Error("原始原因") });

      const { entries } = await manager.files.read_page({
        date: manager.files.list_dates()[0]!,
        direction: "latest",
      });
      expect(entries.map((e) => e.message_preview)).toMatchObject([
        "start",
        "end",
        expect.stringContaining("译文"),
        body,
      ]);
      expect(await manager.files.read_detail(entries[2]!.id, entries[2]!.revision)).toMatchObject({
        content: { pairs: [{ dst: "译文" }] },
      });
      expect(await manager.files.read_detail(entries[3]!.id, entries[3]!.revision)).toMatchObject({
        error: { message: "原始原因", stack: expect.any(String) },
      });
      expect(console_lines[3]).toContain("译文生成失败");
      expect(console_lines[3]).not.toContain("Error:");
    } finally {
      await manager.shutdown();
    }
  });

  it("支持 scope 继承与覆盖、window:false 仅落盘，以及 shutdown 后丢弃新日志", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-scope-"));
    const date = "20260913";
    const file = path.join(dir.path, `app.${date}.jsonl`);
    const log = new LogManager({
      logDir: dir.path,
      now: () => new Date(2026, 8, 13),
      targets: { console: false },
    });
    log.info("全局日志", { scope: { run_id: "" } });
    const scope = { project_path: "project.lg", chat_id: "chat", run_id: "run" };
    const project = log.scope({ project_path: scope.project_path });
    project
      .scope({ chat_id: scope.chat_id })
      .scope({ run_id: "parent" })
      .error("失败", {
        scope: { run_id: scope.run_id, chat_id: "" },
        context: { attempt: 2 },
        error: new Error("boom"),
      });
    project
      .scope({ chat_id: "" })
      .fatal("隐藏", { targets: { window: false }, error: new Error("hidden") });

    const { entries } = await log.files.read_page({ date, direction: "latest" });
    expect(entries).toHaveLength(2);
    expect(await log.files.read_detail(entries[1]!.id, entries[1]!.revision)).toMatchObject({
      scope,
    });

    await log.shutdown();
    const before = fs.readFileSync(file, "utf8");
    const records = before
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records[0]).not.toHaveProperty("scope");
    expect(records[1]).toMatchObject({ scope, error: { context: { attempt: 2 } } });
    expect(records[2]).toMatchObject({
      level: "fatal",
      window: false,
      scope: { project_path: scope.project_path },
    });

    log.info("关闭后");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
});
