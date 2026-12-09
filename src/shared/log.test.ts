import { describe, expect, it } from "vitest";
import {
  format_log_readable_text,
  normalize_log_level,
  normalize_log_scope,
  read_log_content,
} from "./log";

describe("log 基础模型", () => {
  it("规范化归属与等级，校验结构化正文协议并拒绝非法形态", () => {
    expect(normalize_log_level("warning")).toBe("warning");
    expect(normalize_log_level("bad")).toBe("info");
    expect(normalize_log_scope(["project.lg"])).toBeUndefined();
    expect(normalize_log_scope({ project_path: "p.lg", chat_id: "c", run_id: 1 })).toEqual({
      project_path: "p.lg",
      chat_id: "c",
    });

    const translation = {
      kind: "translation_result",
      started_at: "2026-09-13T00:00:00.000Z",
      ended_at: "2026-09-13T00:00:01.000Z",
      summary: ["完成"],
      sections: [{ title: "思考", text: "过程" }],
      pairs: [{ src: "原文", dst: "译文", actor_src: null, actor_dst: "译名" }],
    };
    const request = {
      kind: "request_result",
      request_id: "one",
      summary: [],
      sections: [],
      started_at: "s",
      ended_at: "e",
    };
    expect(read_log_content("普通")).toBe("普通");
    expect(read_log_content(translation)).toEqual(translation);
    expect(read_log_content({ ...request, run_id: "extra" })).toEqual(request);

    for (const invalid of [
      { kind: "markdown", text: "#" },
      { ...translation, pairs: undefined },
      { ...translation, pairs: [{ src: "a", dst: "b", actor_src: 1 }] },
      { ...request, request_id: undefined },
      { ...request, sections: [{ title: "x", text: 1 }] },
      { kind: "text", text: 1 },
    ]) {
      expect(read_log_content(invalid)).toBeNull();
    }
  });

  it("可读正文按内容形态控制错误投影，不重复追加已有摘要的错误消息", () => {
    const plain = format_log_readable_text({
      content: "操作失败",
      error: {
        message: "boom",
        stack: "Error: boom\n    at request",
        cause_chain: [{ message: "root", context: { phase: "open" } }],
        context: { request_id: "r1" },
      },
    });
    for (const token of ["操作失败", "boom", "at request", "root", "open", "r1"]) {
      expect(plain).toContain(token);
    }

    const structured = format_log_readable_text({
      content: {
        kind: "translation_result",
        started_at: "s",
        ended_at: "e",
        summary: ["用户可见摘要"],
        sections: [],
        pairs: [],
      },
      error: { message: "隐藏消息", stack: "ProviderError\n    at req" },
    });
    expect(structured).toContain("用户可见摘要");
    expect(structured).toContain("ProviderError\n    at req");
    expect(structured).not.toContain("隐藏消息");

    const text_obj = { kind: "text" as const, text: "译文生成失败" };
    expect(
      format_log_readable_text({ content: text_obj, error: { message: "原始", stack: "at gen" } }),
    ).toBe(text_obj.text);
  });
});
