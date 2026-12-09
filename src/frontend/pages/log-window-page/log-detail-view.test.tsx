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

  async function render_detail(content: LogContent, error?: LogError): Promise<HTMLDivElement> {
    if (container === null) {
      container = document.body.appendChild(document.createElement("div"));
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

  const read_editor_text = (view: HTMLElement) =>
    [...view.querySelectorAll(".cm-content .cm-line")].map((line) => line.textContent).join("\n");

  it("结构化摘要、请求结果与纯文本按各自布局展示正文与诊断", async () => {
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

    await render_detail({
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

    const text = "译文生成失败 …\n原始原因";
    await render_detail(
      { kind: "text", text },
      { message: "原始原因", stack: "Error: 原始原因\n    at generate" },
    );
    expect(read_editor_text(view)).toBe(text);
    expect(view.querySelector(".log-detail-view__error pre")?.textContent).toContain("at generate");
  });

  it("Agent JSON 高亮与附加诊断分离展示，切回普通文本撤销 JSON 高亮", async () => {
    const content: LogContent = {
      kind: "agent",
      event: "message",
      parts: [{ kind: "text", text: '任务🌸\n  已经完成 "quoted"', payload: '{"ok":true}' }],
    };
    const view = await render_detail(content, {
      message: "调用失败",
      stack: "ProviderError\n    at request",
      cause_chain: [{ message: "connection closed", context: { phase: "read" } }],
      context: { request_id: "request-1" },
    });
    expect(JSON.parse(read_editor_text(view))).toEqual(content);
    const diag = view.querySelector(".log-detail-view__error pre")?.textContent;
    for (const part of ["ProviderError", "at request", "connection closed", "read", "request-1"]) {
      expect(diag).toContain(part);
    }

    await act(async () => {
      await vi.waitFor(() => {
        const spans = [...view.querySelectorAll<HTMLElement>(".cm-content .cm-line span")];
        const prop = spans.find((s) => s.textContent === '"event"');
        const str = spans.find((s) => s.textContent === '"message"');
        expect(prop?.className).toBeTruthy();
        expect(str?.className).toBeTruthy();
        expect(prop?.className).not.toBe(str?.className);
      });
    });

    const plain = '创建工程失败 {"event":"message"}';
    await render_detail(plain, {
      message: "database.busy",
      cause_chain: [{ message: "database is locked" }],
      context: { operation: "journal_mode", sqlite_code: 5 },
    });
    expect(read_editor_text(view)).toBe(plain);
    expect(view.querySelector(".log-detail-view__error pre")?.textContent).toContain("sqlite_code");
    expect(
      [...view.querySelectorAll(".cm-content .cm-line span")].some(
        (s) => s.textContent === '"event"' || s.textContent === '"message"',
      ),
    ).toBe(false);
  });
});
