import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { INPUT_QUERY_DEBOUNCE_MS } from "@frontend/widgets/interactions/use-debounce";
import { FilterableOptionDialog, MultiSelectOptionDialog } from "./filterable-option-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

it("按显示名称筛选，筛选隐藏的选择仍按原始 ID 确认", async () => {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const confirm = vi.fn();
  const render = (readonly: boolean, submitting: boolean) =>
    act(async () =>
      root.render(
        <FilterableOptionDialog
          options={[
            { id: "a", label: "First" },
            { id: "b", label: "Second" },
          ]}
          readonly={readonly}
          submitting={submitting}
          onConfirm={confirm}
          onClose={() => {}}
        />,
      ),
    );
  try {
    await render(false, false);
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((el) => el.textContent?.startsWith(label))!;
    expect(button("app.action.confirm").disabled).toBe(true);
    await act(async () => button("First").click());
    const input = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        " SEC ",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS);
    });
    expect(document.querySelector("[aria-pressed]")?.textContent).toBe("Second");
    for (const [readonly, submitting] of [
      [true, false],
      [false, true],
    ] as const) {
      await render(readonly, submitting);
      expect(button("Second").disabled).toBe(true);
      expect(button("app.action.confirm").disabled).toBe(true);
    }
    await render(false, false);
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => button("app.action.confirm").click());
    expect(confirm).toHaveBeenCalledExactlyOnceWith("a");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("多选模式锁定已存在项、筛选隐藏不丢失已勾选项并支持反选取消", async () => {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const confirm = vi.fn();
  try {
    await act(async () =>
      root.render(
        <MultiSelectOptionDialog
          options={[
            { id: "m-1", label: "Alpha" },
            { id: "m-2", label: "Beta" },
            { id: "m-3", label: "Gamma" },
          ]}
          existing_ids={new Set(["m-1"])}
          submitting={false}
          onConfirm={confirm}
          onClose={() => {}}
        />,
      ),
    );
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((el) => el.textContent?.startsWith(label))!;
    expect(button("Alpha").disabled).toBe(true);
    expect(button("Alpha").getAttribute("data-existing")).toBe("true");
    expect(button("app.action.confirm").disabled).toBe(true);

    // 勾选 Beta 后通过搜索隐藏它，再勾选 Gamma，提交时两者均保留
    await act(async () => button("Beta").click());
    const input = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "gam");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS);
    });
    await act(async () => button("Gamma").click());
    // 反选取消 Gamma 后仍保留已隐藏的 Beta
    await act(async () => button("Gamma").click());
    expect(button("app.action.confirm").disabled).toBe(false);
    await act(async () => button("app.action.confirm").click());
    expect(confirm).toHaveBeenCalledExactlyOnceWith(["m-2"]);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
