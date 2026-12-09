import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { AppError } from "../../shared/error";
import { record_app_error } from "./app-error-reporter";
import { LogManager } from "./log-manager";

describe("record_app_error", () => {
  it("按 AppError severity 映射日志等级（warning / debug）并写入结构化上下文", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-error-"));
    const log_manager = new LogManager({
      consoleWriter: () => undefined,
      logDir: dir.path,
      now: () => new Date(2012, 11, 12, 12, 12, 12),
    });
    try {
      record_app_error(
        new AppError("model.provider_failed", { cause: new Error("provider boom") }),
        {
          logManager: log_manager,
          message: "模型请求失败",
          source: "test",
          context: { request_id: "request-1" },
        },
      );
      record_app_error(new AppError("request.validation_failed"), {
        logManager: log_manager,
        message: "请求无效",
        source: "test",
      });

      const date = log_manager.files.list_dates()[0]!;
      const lines = fs
        .readFileSync(path.join(dir.path, `app.${date}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines[0]).toMatchObject({
        level: "warning",
        source: "test",
        error: {
          message: "provider boom",
          context: { code: "model.provider_failed", request_id: "request-1", severity: "warning" },
        },
      });
      const { entries } = await log_manager.files.read_page({ date, direction: "latest" });
      expect(entries.map((e) => e.level)).toEqual(["warning", "debug"]);
    } finally {
      await log_manager.shutdown();
    }
  });
});
