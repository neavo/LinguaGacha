import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchDialogs } from "./workbench-dialogs";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("WorkbenchDialogs", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.useRealTimers();
  });

  function render_dialog(
    dialog_state: Parameters<typeof WorkbenchDialogs>[0]["dialog_state"],
    on_confirm: () => void,
    on_secondary = vi.fn(),
  ): void {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    act(() => {
      root?.render(
        <WorkbenchDialogs
          dialog_state={dialog_state}
          entries={[]}
          on_confirm={on_confirm}
          on_rename={vi.fn()}
          on_secondary={on_secondary}
          on_close={vi.fn()}
        />,
      );
    });
  }

  it("reset-file 遵循倒计时清空保护，delete-file 立即确认，inherit-import-files 分别触发主次动作", () => {
    vi.useFakeTimers();
    const on_confirm = vi.fn();
    const on_secondary = vi.fn();

    render_dialog(
      { kind: "reset-file", file_paths: ["demo.txt"], pending_path: null, submitting: false },
      on_confirm,
    );
    const primary = () =>
      document.body.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!;
    act(() => primary().click());
    expect(on_confirm).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(Number.parseInt(primary().textContent!, 10) * 1_000);
    });
    act(() => primary().click());
    expect(on_confirm).toHaveBeenCalledTimes(1);

    render_dialog(
      { kind: "delete-file", file_paths: ["demo.txt"], pending_path: null, submitting: false },
      on_confirm,
    );
    act(() => primary().click());
    expect(on_confirm).toHaveBeenCalledTimes(2);

    render_dialog(
      {
        kind: "inherit-import-files",
        file_paths: ["demo.txt"],
        pending_path: "E:/demo.txt",
        submitting: false,
      },
      on_confirm,
      on_secondary,
    );
    act(() => primary().click());
    act(() =>
      document.body
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-secondary-action"]')
        ?.click(),
    );
    expect(on_confirm).toHaveBeenCalledTimes(3);
    expect(on_secondary).toHaveBeenCalledOnce();
  });
});
