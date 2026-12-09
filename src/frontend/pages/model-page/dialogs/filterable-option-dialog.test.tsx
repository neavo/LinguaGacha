import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { INPUT_QUERY_DEBOUNCE_MS } from "@frontend/widgets/interactions/use-debounce";
import { FilterableOptionDialog, MultiSelectOptionDialog } from "./filterable-option-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const btn = (label: string) =>
  [...document.querySelectorAll("button")].find((el) => el.textContent?.startsWith(label))!;

async function filter_query(text: string) {
  const input = document.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS));
}

it("单选按名称筛选、隐藏已选项仍按原 ID 确认，只读与提交期禁用", async () => {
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
    expect(btn("app.action.confirm").disabled).toBe(true);
    await act(async () => btn("First").click());
    await filter_query(" SEC ");
    expect(document.querySelector("[aria-pressed]")?.textContent).toBe("Second");
    for (const [readonly, submitting] of [
      [true, false],
      [false, true],
    ] as const) {
      await render(readonly, submitting);
      expect(btn("Second").disabled).toBe(true);
      expect(btn("app.action.confirm").disabled).toBe(true);
    }
    await render(false, false);
    await act(async () => btn("app.action.confirm").click());
    expect(confirm).toHaveBeenCalledExactlyOnceWith("a");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("多选锁定已有项、筛选隐藏不丢失已勾选项并支持反选取消", async () => {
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
    expect(btn("Alpha").disabled).toBe(true);
    expect(btn("app.action.confirm").disabled).toBe(true);
    await act(async () => btn("Beta").click());
    await filter_query("gam");
    await act(async () => btn("Gamma").click());
    await act(async () => btn("Gamma").click());
    await act(async () => btn("app.action.confirm").click());
    expect(confirm).toHaveBeenCalledExactlyOnceWith(["m-2"]);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
