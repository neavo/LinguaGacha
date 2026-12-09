import { type JSX, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppActionDialog, AppConfirmDialog } from "./app-alert-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/widgets/spinner", () => ({ Spinner: () => <span data-testid="spinner" /> }));

describe("应用模态窗", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root !== null) act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.useRealTimers();
  });

  function render_dialog(element: JSX.Element): void {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    act(() => root?.render(element));
  }

  const read_button = (text: string) =>
    Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (c) => c.textContent?.replace(c.querySelector("kbd")?.textContent ?? "", "") === text,
    ) ?? null;
  const click_button = (text: string) => act(() => read_button(text)?.click());
  const press_key = (key: string, target: EventTarget = document) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true }));
    });

  it("多动作与确认弹窗分别提交对应回调，结构化详情独立于无障碍描述", () => {
    const on_primary = vi.fn();
    const on_secondary = vi.fn();
    const on_close = vi.fn();
    render_dialog(
      <AppActionDialog
        open
        description="请选择处理方式"
        details={
          <ul aria-label="检查结果">
            <li>术语未落实 2</li>
          </ul>
        }
        primaryAction={{ label: "覆盖", onSelect: on_primary }}
        secondaryAction={{ label: "跳过", onSelect: on_secondary }}
        onClose={on_close}
      />,
    );
    expect(document.body.querySelector('[data-slot="alert-dialog-description"]')?.textContent).toBe(
      "请选择处理方式",
    );
    expect(document.body.querySelector('[aria-label="检查结果"]')?.textContent).toBe(
      "术语未落实 2",
    );

    click_button("覆盖");
    click_button("跳过");
    click_button("app.action.cancel");
    expect(on_primary).toHaveBeenCalledTimes(1);
    expect(on_secondary).toHaveBeenCalledTimes(1);
    expect(on_close).toHaveBeenCalledTimes(1);
  });

  it("提交态锁定动作与 Escape、支持次操作加载归属；业务禁用阻止并可恢复确认", () => {
    const on_close = vi.fn();
    const on_primary = vi.fn();
    render_dialog(
      <AppActionDialog
        open
        description="正在清空"
        submitting
        submittingAction="secondary"
        primaryAction={{ label: "主操作", onSelect: on_primary }}
        secondaryAction={{ label: "次操作", onSelect: vi.fn() }}
        onClose={on_close}
      />,
    );
    expect(read_button("app.action.loading")?.disabled).toBe(true);
    expect(read_button("主操作")?.disabled).toBe(true);
    expect(read_button("次操作")).toBeNull();
    expect(document.body.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);

    press_key("Escape");
    press_key("Enter", document.body.querySelector('[data-slot="alert-dialog-content"]')!);
    click_button("app.action.cancel");
    expect(on_close).not.toHaveBeenCalled();
    expect(on_primary).not.toHaveBeenCalled();

    render_dialog(
      <AppConfirmDialog
        open
        description="是否确认？"
        confirmDisabled
        onConfirm={on_primary}
        onClose={on_close}
      />,
    );
    press_key("Enter", document.body.querySelector('[data-slot="alert-dialog-content"]')!);
    expect(on_primary).not.toHaveBeenCalled();

    render_dialog(
      <AppConfirmDialog
        open
        description="是否确认？"
        confirmDisabled={false}
        onConfirm={on_primary}
        onClose={on_close}
      />,
    );
    press_key("Enter", document.body.querySelector('[data-slot="alert-dialog-content"]')!);
    press_key("Escape");
    expect(on_primary).toHaveBeenCalledOnce();
    expect(on_close).toHaveBeenCalledOnce();
  });

  it("倒计时锁定点击与回车、结束后开放；dismissible=false 隐藏取消并拦截 Escape", () => {
    vi.useFakeTimers();
    const on_confirm = vi.fn();
    render_dialog(
      <AppActionDialog
        open
        confirmDelay
        dismissible={false}
        description="模型槽位已重置"
        primaryAction={{ label: "app.action.confirm", onSelect: on_confirm }}
      />,
    );
    expect(document.querySelector('[data-slot="alert-dialog-cancel"]')).toBeNull();
    const content = document.body.querySelector('[data-slot="alert-dialog-content"]')!;
    press_key("Escape", content);
    expect(document.querySelector('[data-slot="alert-dialog-content"]')).not.toBeNull();

    const countdown = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.startsWith("3s"),
    )!;
    expect(countdown.disabled).toBe(true);
    act(() => countdown.click());
    press_key("Enter", content);
    expect(on_confirm).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(Number.parseInt(countdown.textContent!, 10) * 1_000);
    });
    expect(read_button("app.action.confirm")?.disabled).toBe(false);
    press_key("Enter", content);
    expect(on_confirm).toHaveBeenCalledOnce();
  });
});
