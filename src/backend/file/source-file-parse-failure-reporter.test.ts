import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../shared/error";
import {
  log_source_file_diagnostics,
  source_operation_error,
} from "./source-file-parse-failure-reporter";

describe("source-file-parse-failure-reporter", () => {
  it("多阶段失败合并目录变化并保留已提交计数", () => {
    const inner = source_operation_error(new AppError("data.committed_sync_failed"), ["second"], 2);
    expect(source_operation_error(inner, ["first", "second"])).toMatchObject({
      code: "data.committed_sync_failed",
      cause: inner,
      public_details: {
        source_operation: { saved_assets: 2, directory_changes: ["first", "second"] },
      },
    });
  });

  it("归集错误码并为每条失败与局部警告输出带定位的日志", () => {
    const warning = vi.fn();
    const syntax = new SyntaxError("bad json");
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const member_error = { name: "Error", message: "member denied" };

    log_source_file_diagnostics({
      source: "project-import",
      log_manager: { warning },
      failures: [
        { source_path: "E:/input/broken.json", file_path: "broken.json", error: syntax },
        { source_path: "E:/input/missing.txt", file_path: "", error: missing },
        { source_path: "E:/input/io.txt", file_path: "", error: new Error() },
        {
          source_path: "E:/input/app.txt",
          file_path: "",
          error: new AppError("file.parse_failed"),
        },
      ],
      warnings: [
        {
          code: "script_syntax_error",
          file_path: "game",
          internal_file_path: "data/CommonEvents.json",
          json_path: [1, "list", 0, "parameters", 0],
          diagnostics: [{ message: "Unexpected token", line: 2, column: 4 }],
        },
        {
          code: "source_preparation_failed",
          file_path: "game",
          internal_file_path: "data/Locked.json",
          stage: "read",
          error: member_error,
          diagnostics: [{ message: "member denied", line: null, column: null }],
        },
      ],
    });

    expect(warning).toHaveBeenCalledTimes(6);
    expect(warning.mock.calls.slice(0, 4).map(([, entry]) => entry.context.code)).toEqual([
      "file.parse_failed",
      "file.not_found",
      "file.io_failed",
      "file.parse_failed",
    ]);
    expect(warning).toHaveBeenNthCalledWith(1, "broken.json - bad json", {
      source: "project-import",
      error: syntax,
      context: {
        source_path: "E:/input/broken.json",
        file_path: "broken.json",
        code: "file.parse_failed",
      },
    });
    expect(warning).toHaveBeenNthCalledWith(
      5,
      'game/data/CommonEvents.json $[1]["list"][0]["parameters"][0]:2:4 - Unexpected token',
      expect.objectContaining({ source: "project-import", error: undefined }),
    );
    expect(warning).toHaveBeenNthCalledWith(
      6,
      "game/data/Locked.json  - member denied",
      expect.objectContaining({ error: member_error }),
    );
  });
});
