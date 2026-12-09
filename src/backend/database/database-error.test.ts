import { describe, expect, it } from "vitest";
import { AppError } from "../../shared/error";
import { database_error } from "./database-error";

describe("database_error", () => {
  it("按 SQLite 扩展码映射业务错误，保留已有业务错误且不按消息猜测锁冲突", () => {
    for (const [errcode, code] of [
      [5, "database.busy"],
      [517, "database.busy"],
      [18, "file.asset_too_large"],
      [6, "runtime.internal_invariant"],
    ] as const) {
      const cause = Object.assign(new Error("sqlite failure"), { errcode });
      expect(database_error(cause, "/private/project.lg", "journal_mode")).toMatchObject({
        code,
        cause,
        diagnostic_context: {
          operation: "journal_mode",
          sqlite_code: errcode,
          project: { basename: "project.lg" },
        },
      });
    }
    const expected = new AppError("request.validation_failed");
    expect(database_error(expected, "project.lg", "op")).toBe(expected);
    expect(database_error(new Error("database is locked"), "project.lg", "op").code).toBe(
      "runtime.internal_invariant",
    );
  });
});
