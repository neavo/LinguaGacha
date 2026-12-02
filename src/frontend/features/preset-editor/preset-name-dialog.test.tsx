import { act } from "react";

import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import { PresetNameDialog } from "./preset-name-dialog";

describe("PresetNameDialog", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
  });

  it("编辑名称后用 Enter 提交，提交期间阻止重复操作", async () => {
    const on_change = vi.fn();
    const on_submit = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = (value: string, submitting: boolean) =>
      act(async () => {
        root?.render(
          <PresetNameDialog
            state={{
              input: { error_message: null, reveal: 0, ref: null },
              open: true,
              mode: "save",
              value,
              submitting,
              target_virtual_id: null,
            }}
            on_change={on_change}
            on_submit={on_submit}
            on_close={() => {}}
          />,
        );
      });

    await render("", false);
    const input = document.querySelector("input");
    if (!(input instanceof HTMLInputElement)) {
      throw new Error("缺少预设名称输入框。");
    }
    await act(async () => {
      const value_setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      value_setter?.call(input, "新预设");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(on_change).toHaveBeenCalledWith("新预设");
    expect(on_submit).toHaveBeenCalledOnce();
    await render("新预设", true);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(on_submit).toHaveBeenCalledOnce();
  });
});
