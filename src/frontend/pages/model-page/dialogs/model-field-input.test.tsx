import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModelFieldInput } from "./model-field-input";

it("Enter 提交一次，失败后回滚并允许重新提交同一值", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const pending = Promise.withResolvers<boolean>();
  const save = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true);
  try {
    await act(async () =>
      root.render(<ModelFieldInput value="1" normalize={(text) => text.trim()} onCommit={save} />),
    );
    const input = host.querySelector("input")!;
    async function edit_and_submit() {
      await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          " 0.65 ",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
    }
    await edit_and_submit();
    expect(save).toHaveBeenCalledExactlyOnceWith("0.65");
    expect(input.readOnly).toBe(true);
    await act(async () => pending.resolve(false));
    expect(input.value).toBe("1");
    await edit_and_submit();
    expect(save).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
