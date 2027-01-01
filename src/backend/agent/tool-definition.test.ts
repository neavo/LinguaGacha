import { setTimeout } from "node:timers/promises";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../shared/error";
import {
  AGENT_TOOL_OUTPUT_MAX_BYTES,
  AgentToolError,
  agent_tool_result,
  define_agent_tool,
  is_agent_cancellation,
  normalize_agent_tool_error,
} from "./tool-definition";

describe("Agent 工具公共边界", () => {
  it("结果与错误序列化、异常规范化、聚合异常主因与根 Schema 约束", () => {
    const details = { status: "applied", values: [1, 2] };
    const result = agent_tool_result(details);
    expect(result.details).toEqual(details);
    expect(JSON.parse(result.output[0]!.text)).toEqual(details);

    const tool_err = new AgentToolError({ code: "quality_rule.invalid_change", path: "write[0]" });
    expect(JSON.parse(tool_err.message)).toEqual(tool_err.details);
    expect(normalize_agent_tool_error(tool_err)).toBe(tool_err);

    const conflict = new AppError("data.revision_conflict", {
      message: "quality revision changed",
      public_details: { section: "quality", expected_revision: 2, current_revision: 3 },
    });
    expect(normalize_agent_tool_error(conflict)).toMatchObject({
      details: { code: "data.revision_conflict", expected_revision: 2, current_revision: 3 },
      cause: conflict,
      severity: "expected",
    });

    const unknown = new Error("provider secret");
    expect(normalize_agent_tool_error(unknown)).toMatchObject({
      details: { code: "tool_failed" },
      cause: unknown,
      severity: "fault",
    });

    const primary = new AppError("model.provider_failed", {
      message: "rejected",
      public_details: { status: 400 },
    });
    expect(normalize_agent_tool_error(primary).severity).toBe("warning");
    const aggregate = new AggregateError([primary, new Error("log failed")], "failed", {
      cause: primary,
    });
    expect(normalize_agent_tool_error(aggregate)).toMatchObject({
      details: { code: "model.provider_failed", status: 400 },
      cause: aggregate,
      severity: "fault",
    });
    expect(normalize_agent_tool_error(new AggregateError([primary], "failed")).details).toEqual({
      code: "tool_failed",
    });

    expect(() =>
      define_agent_tool({
        name: "invalid_tool",
        description: "测试",
        parameters: Type.Union([Type.Object({}), Type.Object({ value: Type.String() })], {
          type: "object",
        }),
        execute: vi.fn(),
      }),
    ).toThrow();

    const default_tool = define_agent_tool({
      name: "default_limits_tool",
      description: "默认熔断上限",
      parameters: Type.Object({}),
      execute: vi.fn(),
    });
    expect(default_tool.outputLimits).toEqual({
      maxBytes: AGENT_TOOL_OUTPUT_MAX_BYTES,
      maxLines: Number.MAX_SAFE_INTEGER,
    });
  });

  it("取消要求信号与取消事实，真实故障与复合失败仍保留", async () => {
    const controller = new AbortController();
    const reason = new Error("停止");
    expect(is_agent_cancellation(reason, controller.signal)).toBe(false);
    controller.abort(reason);
    expect(is_agent_cancellation(reason, controller.signal)).toBe(true);
    expect(is_agent_cancellation(new AppError("runtime.cancelled"), controller.signal)).toBe(true);
    expect(
      is_agent_cancellation(
        new AppError("request.validation_failed", {
          diagnostic_context: { reason: "agent_message_invalidated" },
        }),
        controller.signal,
      ),
    ).toBe(true);
    expect(is_agent_cancellation(new Error("真实故障"), controller.signal)).toBe(false);
    expect(
      is_agent_cancellation(new DOMException("其它取消", "AbortError"), controller.signal),
    ).toBe(false);
    const wrapped = await setTimeout(0, undefined, { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    expect(is_agent_cancellation(wrapped, controller.signal)).toBe(true);
    expect(
      is_agent_cancellation(new AggregateError([reason, new Error("刷新失败")]), controller.signal),
    ).toBe(false);
  });
});
