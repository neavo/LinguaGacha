import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useDesktopRecovery, type DesktopRecoveryActions } from "./desktop-recovery";

const capture = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/diagnostics/renderer-error-reporter", () => ({
  capture_renderer_error: capture,
}));

afterEach(() => capture.mockClear());

it("未加载不触发，并发恢复共享一次刷新，失败时写入诊断上下文", async () => {
  let actions!: DesktopRecoveryActions;
  const refresh = vi.fn<() => Promise<void>>();
  function Probe(props: { loaded: boolean }) {
    actions = useDesktopRecovery({
      project_loaded: props.loaded,
      project_path: props.loaded ? "E:/demo/demo.lg" : "",
      refresh_project_state: refresh,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Probe loaded={false} />));
    await act(async () => actions.refresh_project_state_after_error("entries_save", undefined));
    expect(refresh).not.toHaveBeenCalled();

    // 同一项目并发恢复只执行一次完整刷新。
    const gate = Promise.withResolvers<void>();
    refresh.mockReturnValueOnce(gate.promise);
    await act(async () => root.render(<Probe loaded />));
    const first = actions.refresh_project_state_after_error("sse_failed", {
      topic: "project.data_changed",
    });
    const second = actions.refresh_project_state_after_error("write_failed", { operation: "save" });
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(capture).not.toHaveBeenCalled();

    // 恢复失败时上报 state-recovery 诊断。
    refresh.mockRejectedValueOnce(new Error("manifest boom"));
    await act(async () =>
      actions.refresh_project_state_after_error(
        "entries_save",
        { source: "quality_rule_update" },
        { page: "glossary" },
      ),
    );
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        source: "state-recovery",
        triggeringEvent: { source: "quality_rule_update" },
        context: expect.objectContaining({
          reason: "entries_save",
          recovery: "project_state",
          page: "glossary",
        }),
      }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});
