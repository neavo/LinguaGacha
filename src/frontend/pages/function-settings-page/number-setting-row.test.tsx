import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NumberSettingRow } from "./number-setting-row";

describe("NumberSettingRow", () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: ComponentProps<typeof NumberSettingRow>;
  const save = vi.fn(async (_value: number) => {});

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    props = {
      title: "数量",
      description: "说明",
      invalid_message: "无效数量",
      value: 3,
      min: 0,
      max: 10,
      integer: true,
      pending: false,
      on_commit: save,
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    save.mockReset();
  });

  async function render(): Promise<HTMLInputElement> {
    await act(async () => root.render(<NumberSettingRow {...props} />));
    return container.querySelector("input")!;
  }

  async function edit(input: HTMLInputElement, value: string): Promise<void> {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  const blur_out = (input: HTMLInputElement) =>
    act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

  it("无效草稿保留并标错，合法整数与非整数模式均在失焦后提交", async () => {
    const input = await render();
    await edit(input, "1.5");
    await blur_out(input);
    expect(input.value).toBe("1.5");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(save).not.toHaveBeenCalled();

    await edit(input, "7");
    await blur_out(input);
    expect(save).toHaveBeenCalledExactlyOnceWith(7);

    props.integer = false;
    await render();
    await edit(input, "1.5");
    await blur_out(input);
    expect(save).toHaveBeenLastCalledWith(1.5);
  });

  it("Enter 与失焦只提交一次，失败回滚权威值，同值与仅聚焦外部更新免回写", async () => {
    const pending = Promise.withResolvers<void>();
    save.mockImplementationOnce(() => pending.promise);
    const input = await render();

    await edit(input, "3");
    await blur_out(input);
    expect(save).not.toHaveBeenCalled();

    await edit(input, "7");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    props.pending = true;
    await render();
    expect(input.disabled).toBe(true);

    await act(async () => pending.resolve());
    props.pending = false;
    props.value = 3;
    await render();
    await blur_out(input);
    expect(save).toHaveBeenCalledExactlyOnceWith(7);
    expect(input.value).toBe("3");

    // 仅聚焦未改动时收到外部快照，失焦采用新值且不提交；编辑中草稿不被外部覆盖。
    await act(async () => input.focus());
    props.value = 5;
    await render();
    expect(input.value).toBe("3");
    await act(async () => input.blur());
    expect(input.value).toBe("5");
    expect(save).toHaveBeenCalledTimes(1);

    await edit(input, "8");
    props.value = 6;
    await render();
    expect(input.value).toBe("8");
    await blur_out(input);
    expect(save).toHaveBeenLastCalledWith(8);
    expect(input.value).toBe("6");
  });
});
