import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  capture_renderer_error,
  install_renderer_global_error_handlers,
  update_renderer_diagnostics_context,
} from "./renderer-error-reporter";

const report = vi.hoisted(() => vi.fn(async (_payload?: unknown) => undefined));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ report_renderer_error: report }));

describe("renderer-error-reporter", () => {
  beforeEach(() => {
    Reflect.deleteProperty(window, "desktopApp");
    report.mockClear();
    update_renderer_diagnostics_context({});
  });

  it("上报诊断上下文、同步到主进程并对短时间重复异常去重", () => {
    const sync_main = vi.fn();
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: { reportRendererDiagnostics: sync_main },
    });

    update_renderer_diagnostics_context({
      route: "files",
      project: { loaded: true, path: "E:/demo/demo.lg" },
      task: { status: "running", runRevision: 7 },
    });
    expect(sync_main).toHaveBeenCalledWith(
      expect.objectContaining({ route: "files", task: { status: "running", runRevision: 7 } }),
    );

    const error = new Error("批量应用失败");
    capture_renderer_error(error, {
      source: "scheduler",
      dedupeKey: "same-error",
      triggeringEvent: { topic: "project.data_changed", updatedSections: ["items"] },
    });
    capture_renderer_error(error, { source: "scheduler", dedupeKey: "same-error" });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "scheduler",
        route: "files",
        project: {
          loaded: true,
          path: { basename: "demo.lg", pathHash: expect.any(String), length: 15 },
        },
      }),
    );
  });

  it("全局异常处理器脱敏文件路径并仅上报路径和 URL 摘要", () => {
    const uninstall = install_renderer_global_error_handlers();
    window.dispatchEvent(
      new ErrorEvent("error", {
        error: new Error("全局爆炸"),
        filename: "E:/secret/app/renderer.js",
        lineno: 12,
        colno: 5,
      }),
    );
    uninstall();

    const payload = report.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      source: "global",
      error: { message: "全局爆炸" },
      context: {
        eventKind: "error",
        filename: { basename: "renderer.js", pathHash: expect.any(String), length: 25 },
        line: 12,
        column: 5,
      },
    });
    expect(JSON.stringify(payload.context)).not.toContain("secret");
  });
});
