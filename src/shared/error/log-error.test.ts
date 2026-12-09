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
  it("聚合异常经过 JSON 传递后保留两个原因和诊断字段", () => {
    const original = new AppError("database.busy", {
      cause: new Error("database is locked"),
      diagnostic_context: { operation: "journal_mode", sqlite_code: 5 },
    });
    const error = new AggregateError([original, new Error("close failed")], "cleanup failed", {
      cause: original,
    });
    const snapshot = normalize_log_error(
      JSON.parse(JSON.stringify(to_log_error(error))),
      "unknown",
    );
    expect(snapshot.cause_chain).toMatchObject([
      { message: "database is locked", context: { operation: "journal_mode", sqlite_code: 5 } },
      { message: "database is locked" },
      { message: "close failed" },
    ]);
  });

  it("跨线程错误快照作为 cause 时保留原始原因链和调用栈", () => {
    const root = new Error("打印失败");
    root.stack = "Error: 打印失败\n    at print_pdf";
    const worker_error = new Error("PDF 生成失败", { cause: root });
    worker_error.stack = "Error: PDF 生成失败\n    at build_pdf_document";
    const snapshot = structuredClone(to_log_error(worker_error));
    const error = new Error(snapshot.message, { cause: snapshot });

    expect(to_log_error(error).cause_chain).toEqual([
      { name: "Error", message: "PDF 生成失败", stack: worker_error.stack },
      { name: "Error", message: "打印失败", stack: root.stack },
    ]);
  });

  it("把 Error 归一为可跨边界传递的结构化错误快照", () => {
    const error = new Error("供应商爆炸") as Error & { cause?: unknown };
    error.cause = new Error("底层连接失败");
    error.stack = "Error: 供应商爆炸\n    at request";

    const log_error = to_log_error(error, {
      provider: "openai-compatible",
      retries: 2,
      progress: {
        value: Number.POSITIVE_INFINITY,
      },
    });

    expect(log_error).toMatchObject({
      name: "Error",
      message: "供应商爆炸",
      stack: "Error: 供应商爆炸\n    at request",
      cause_chain: [
        {
          name: "Error",
          message: "底层连接失败",
        },
      ],
      context: {
        provider: "openai-compatible",
        retries: 2,
        progress: {
          value: "Infinity",
        },
      },
    });
  });

  it("把 AppError 事实合并到日志上下文", () => {
    const error = new AppError("runtime.internal_invariant", {
      public_details: { request: "safe" },
      diagnostic_context: { stage: "commit" },
      cause: new Error("底层失败"),
    });

    const snapshot = to_app_error_log_snapshot(error, {
      context: { request_id: "request-1" },
    });

    expect(snapshot).toMatchObject({
      level: "error",
      error: {
        context: {
          code: "runtime.internal_invariant",
          severity: "fault",
          public_details: { request: "safe" },
          diagnostic_context: { stage: "commit" },
          request_id: "request-1",
        },
        cause_chain: [{ name: "Error", message: "底层失败" }],
      },
    });
  });

  it.each([
    ["request.validation_failed", "debug"],
    ["model.provider_failed", "warning"],
    ["runtime.internal_invariant", "error"],
  ] as const)("把 %s 映射为 %s 日志等级", (code, expected_level) => {
    expect(to_app_error_log_snapshot(new AppError(code)).level).toBe(expected_level);
  });

  it("会把误拼进 message 的调用栈拆到 stack 字段", () => {
    const log_error = log_error_from_message("请求失败\n    at Provider.request\n    at run");

    expect(log_error).toEqual({
      message: "请求失败",
      stack: "at Provider.request\n    at run",
    });
  });

  it("跨线程坏载荷会降级为稳定 fallback 错误", () => {
    expect(normalize_log_error({ message: "" }, "worker 执行失败")).toEqual({
      message: "worker 执行失败",
    });
    expect(normalize_log_error("boom", "worker 执行失败")).toEqual({
      message: "worker 执行失败",
    });
  });

  it("跨线程快照还原 AppError 身份，缺少有效错误码时视为通道故障", () => {
    const provider = new AppError("model.provider_failed", {
      message: "reasoning effort is not supported",
      public_details: { status: 400 },
    });
    // 结构化克隆与 worker 消息传输一致，只保留可序列化字段。
    expect(restore_app_error(structuredClone(to_log_error(provider)), "fallback")).toMatchObject({
      code: "model.provider_failed",
      message: "reasoning effort is not supported",
      public_details: { status: 400 },
      severity: "warning",
    });
    expect(restore_app_error(to_log_error(new Error("boom")), "fallback")).toMatchObject({
      code: "worker.failed",
      message: "boom",
      public_details: {},
    });
  });

  it("归一化路径摘要值对象且不暴露原始目录", () => {
    const log_error = normalize_log_error(
      {
        message: "worker 爆炸",
        context: {
          projectPath: summarize_log_error_path("E:/secret/project/demo.lg"),
        },
      },
      "worker 执行失败",
    );

    expect(log_error.context).toMatchObject({
      projectPath: {
        basename: "demo.lg",
        pathHash: expect.any(String),
        length: 25,
      },
    });
    expect(JSON.stringify(log_error.context)).not.toContain("secret");
  });

  it("URL 摘要不暴露原始路径、query 或 hash", () => {
    const summary = summarize_log_error_url(
      "file:///E:/secret/project/index.html?token=hidden#route",
    );

    expect(summary).toEqual({
      scheme: "file",
      hostHash: expect.any(String),
      pathBasename: "index.html",
      hrefHash: expect.any(String),
      length: 55,
    });
    expect(JSON.stringify(summary)).not.toContain("secret");
    expect(JSON.stringify(summary)).not.toContain("token");
  });

  it("保留调用边界定义的错误上下文字段并裁剪为 JSON 值", () => {
    const context = sanitize_log_error_context({
      error_code: -105,
      error_description: "NAME_NOT_RESOLVED",
      validated_url: "http://127.0.0.1:5173/",
      nested: {
        elapsed_ms: Number.NaN,
      },
    });

    expect(context).toEqual({
      error_code: -105,
      error_description: "NAME_NOT_RESOLVED",
      validated_url: "http://127.0.0.1:5173/",
      nested: {
        elapsed_ms: "NaN",
      },
    });
  });

  it("诊断格式化支持非 Error 对象与 symbol/function/bigint 值", () => {
    function named_handler(): void {}

    expect(format_diagnostic_value({ status: 503, tag: Symbol("retry") })).toBe(
      '{"status":503,"tag":"Symbol(retry)"}',
    );
    expect(format_diagnostic_value(Symbol("boom"))).toBe("Symbol(boom)");
    expect(format_diagnostic_value(named_handler)).toBe("[function named_handler]");
    expect(format_diagnostic_value(() => undefined)).toBe("[function]");
    expect(format_diagnostic_value(42n)).toBe("42");
    expect(format_diagnostic_value(null, "fallback")).toBe("fallback");
    expect(to_log_error(Symbol("fatal"))).toEqual({ message: "Symbol(fatal)" });
    expect(to_log_error(99n)).toEqual({ message: "99" });
    expect(to_log_error(named_handler)).toEqual({ message: "[function named_handler]" });
  });
});
