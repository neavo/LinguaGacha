import { describe, expect, it } from "vitest";
import { AppError } from "./app-error";
import {
  format_diagnostic_value,
  log_error_from_message,
  normalize_log_error,
  restore_app_error,
  sanitize_log_error_context,
  summarize_log_error_path,
  summarize_log_error_url,
  to_app_error_log_snapshot,
  to_log_error,
} from "./log-error";

describe("log error", () => {
  it("聚合异常与跨线程 cause 链经过序列化后保留原因链、调用栈和诊断上下文", () => {
    const original = new AppError("database.busy", {
      cause: new Error("database is locked"),
      diagnostic_context: { operation: "journal_mode", sqlite_code: 5 },
    });
    const aggregate = new AggregateError([original, new Error("close failed")], "cleanup failed", {
      cause: original,
    });
    expect(
      normalize_log_error(JSON.parse(JSON.stringify(to_log_error(aggregate))), "unknown")
        .cause_chain,
    ).toMatchObject([
      { message: "database is locked", context: { operation: "journal_mode", sqlite_code: 5 } },
      { message: "database is locked" },
      { message: "close failed" },
    ]);

    const root = Object.assign(new Error("打印失败"), { stack: "Error: 打印失败\n    at print" });
    const worker_err = Object.assign(new Error("PDF 失败", { cause: root }), {
      stack: "Error: PDF 失败\n    at build",
    });
    const cloned = structuredClone(to_log_error(worker_err));
    expect(to_log_error(new Error(cloned.message, { cause: cloned })).cause_chain).toEqual([
      { name: "Error", message: "PDF 失败", stack: worker_err.stack },
      { name: "Error", message: "打印失败", stack: root.stack },
    ]);
  });

  it("AppError 映射日志等级并可跨线程还原身份，非受控错误还原为 worker.failed", () => {
    for (const [code, level] of [
      ["request.validation_failed", "debug"],
      ["model.provider_failed", "warning"],
      ["runtime.internal_invariant", "error"],
    ] as const) {
      expect(to_app_error_log_snapshot(new AppError(code)).level).toBe(level);
    }

    const provider = new AppError("model.provider_failed", {
      message: "unsupported",
      public_details: { status: 400 },
      diagnostic_context: { stage: "req" },
    });
    expect(
      to_app_error_log_snapshot(provider, { context: { request_id: "r1" } }).error.context,
    ).toMatchObject({
      code: "model.provider_failed",
      public_details: { status: 400 },
      diagnostic_context: { stage: "req" },
      request_id: "r1",
    });
    expect(restore_app_error(structuredClone(to_log_error(provider)), "fallback")).toMatchObject({
      code: "model.provider_failed",
      message: "unsupported",
      public_details: { status: 400 },
      severity: "warning",
    });
    expect(restore_app_error(to_log_error(new Error("boom")), "fallback")).toMatchObject({
      code: "worker.failed",
      message: "boom",
      public_details: {},
    });
  });

  it("路径与 URL 摘要脱敏且不泄露目录与查询参数，上下文字段安全裁剪非有限数", () => {
    const path_summary = summarize_log_error_path("E:/secret/project/demo.lg");
    const url_summary = summarize_log_error_url(
      "file:///E:/secret/project/index.html?token=hidden#route",
    );
    expect(path_summary).toMatchObject({
      basename: "demo.lg",
      pathHash: expect.any(String),
      length: 25,
    });
    expect(url_summary).toMatchObject({
      scheme: "file",
      pathBasename: "index.html",
      hrefHash: expect.any(String),
    });
    expect(JSON.stringify({ path_summary, url_summary })).not.toMatch(/secret|token/u);

    expect(
      sanitize_log_error_context({
        code: -105,
        nested: { elapsed: Number.NaN, inf: Number.POSITIVE_INFINITY },
      }),
    ).toEqual({ code: -105, nested: { elapsed: "NaN", inf: "Infinity" } });
  });

  it("拆分混入消息的调用栈、降级坏载荷并格式化非 Error 诊断值", () => {
    expect(log_error_from_message("请求失败\n    at Provider.request\n    at run")).toEqual({
      message: "请求失败",
      stack: "at Provider.request\n    at run",
    });
    expect(normalize_log_error({ message: "" }, "fallback")).toEqual({ message: "fallback" });
    expect(normalize_log_error("boom", "fallback")).toEqual({ message: "fallback" });
    expect(format_diagnostic_value({ status: 503, tag: Symbol("retry") })).toBe(
      '{"status":503,"tag":"Symbol(retry)"}',
    );
    expect(format_diagnostic_value(() => undefined)).toBe("[function]");
    expect(format_diagnostic_value(42n)).toBe("42");
    expect(format_diagnostic_value(null, "fallback")).toBe("fallback");
    expect(to_log_error(Symbol("fatal"))).toEqual({ message: "Symbol(fatal)" });
  });
});
