import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import type { LogContent } from "@shared/log";
import type { LogError } from "@shared/error";

vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

import { LogDetailView } from "./log-detail-view";

describe("LogDetailView", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  /** 公共挂载只补齐详情元数据，用例明确提供需要观察的正文和错误。 */
  async function render_detail(content: LogContent, error?: LogError): Promise<HTMLDivElement> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(
        <TooltipProvider>
          <LocaleProvider locale="zh-CN">
            <LogDetailView
              detail={{
                id: "log-1",
                date: "20260913",
                revision: "rev",
                line: 1,
                created_at: "2026-09-13T00:00:01.000Z",
                level: "info",
                source: "test",
                content,
                ...(error === undefined ? {} : { error }),
              }}
            />
          </LocaleProvider>
        </TooltipProvider>,
      );
    });
    await act(() => vi.dynamicImportSettled());
    return container;
  }

  /** 按逻辑行读取正文，保留 JSON 换行并排除行号与换行按钮。 */
  function read_editor_text(view: HTMLElement): string {
    return [...view.querySelectorAll(".cm-content .cm-line")]
      .map((line) => line.textContent)
      .join("\n");
  }

  it("结构化摘要显示用户错误且诊断区只显示调用栈", async () => {
    const view = await render_detail(
      {
        kind: "translation_result",
        started_at: "2026-09-13T00:00:00.000Z",
        ended_at: "2026-09-13T00:00:01.000Z",
        summary: ["用户可见摘要"],
        sections: [],
        pairs: [],
      },
      { message: "不应单独展示的错误消息", stack: "ProviderError\n    at request" },
    );
    expect(view.querySelector(".log-detail-view__summary")?.textContent).toContain("用户可见摘要");
    expect(view.querySelector(".log-detail-view__error pre")?.textContent).toBe(
      "ProviderError\n    at request",
    );
    expect(view.textContent).not.toContain("不应单独展示的错误消息");
  });

  it("请求结果共用摘要和段落，省略翻译对照", async () => {
    const view = await render_detail({
      kind: "request_result",
      request_id: "one",
      started_at: "start",
      ended_at: "end",
      summary: ["请求完成"],
      sections: [{ title: "响应正文", text: "完整回答" }],
    });
    expect(view.textContent).toContain("请求完成");
    expect(view.textContent).toContain("完整回答");
    expect(view.querySelector(".log-detail-view__result")).toBeNull();
  });

  it("可读正文使用纯文本编辑器，诊断单独展示", async () => {
    const text = "译文生成失败 …\n原始原因";
    const view = await render_detail(
      { kind: "text", text },
      { message: "原始原因", stack: "Error: 原始原因\n    at generate" },
    );
    expect(read_editor_text(view)).toBe(text);
    expect(view.querySelector(".log-detail-view__error pre")?.textContent).toContain("at generate");
  });

  it("Agent JSON 区分字段与字符串高亮并保留正文语义", async () => {
    const content: LogContent = {
      kind: "agent",
      event: "message",
      parts: [{ kind: "text", text: '任务🌸\n  已经完成 "quoted"', payload: '{"ok":true}' }],
    };
    const view = await render_detail(content);
    expect(JSON.parse(read_editor_text(view))).toEqual(content);

    // CodeMirror 可在首帧后完成解析，断言等待实际高亮结果。
    await act(async () => {
      await vi.waitFor(() => {
        const spans = [...view.querySelectorAll<HTMLElement>(".cm-content .cm-line span")];
        const property = spans.find((span) => span.textContent === '"event"');
        const string = spans.find((span) => span.textContent === '"message"');
        expect(property?.className).toBeTruthy();
        expect(string?.className).toBeTruthy();
        expect(property?.className).not.toBe(string?.className);
      });
    });
  });

  it("切换到普通错误文本撤销 JSON 高亮并显示诊断字段", async () => {
    const view = await render_detail({ kind: "agent", event: "message" });
    const text = '创建工程失败 {"event":"message"}';
    await render_detail(text, {
      message: "database.busy",
      cause_chain: [{ message: "database is locked" }],
      context: { operation: "journal_mode", sqlite_code: 5 },
    });

    expect(read_editor_text(view)).toBe(text);
    const diagnostics = view.querySelector(".log-detail-view__error pre")?.textContent;
    for (const part of ["database.busy", "database is locked", "journal_mode", "sqlite_code"]) {
      expect(diagnostics).toContain(part);
    }
    expect(
      [...view.querySelectorAll(".cm-content .cm-line span")].some(
        (span) => span.textContent === '"event"' || span.textContent === '"message"',
      ),
    ).toBe(false);
  });

  it("Agent 附加诊断完整显示且不进入 JSON 正文", async () => {
    const content: LogContent = { kind: "agent", event: "run_end", status: "error" };
    const view = await render_detail(content, {
      message: "调用失败",
      stack: "ProviderError\n    at request",
      cause_chain: [{ message: "connection closed", context: { phase: "read" } }],
      context: { request_id: "request-1" },
    });

    expect(JSON.parse(read_editor_text(view))).toEqual(content);
    const diagnostics = view.querySelector(".log-detail-view__error pre")?.textContent;
    for (const text of ["ProviderError", "at request", "connection closed", "read", "request-1"]) {
      expect(diagnostics).toContain(text);
    }
    await render_detail(content, { message: "没有调用栈的错误" });
    expect(view.querySelector(".log-detail-view__error pre")?.textContent).toBe("没有调用栈的错误");
  });
});
