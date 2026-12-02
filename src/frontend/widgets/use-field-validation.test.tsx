import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useFieldValidation } from "./use-field-validation";

it("提交前跳过校验，修正后的下一次编辑重新等待提交", async () => {
  const root = createRoot(document.createElement("div"));
  const validate = vi.fn<() => string | null>(() => "名称无效");
  let field!: ReturnType<typeof useFieldValidation>;
  function Field() {
    field = useFieldValidation(validate);
    return null;
  }
  const render = () => act(async () => root.render(<Field />));
  try {
    await render();
    expect(validate).not.toHaveBeenCalled();
    await act(async () => {
      expect(field.accept()).toBe(false);
    });
    expect(field.input.error_message).toBe("名称无效");
    validate.mockReturnValue(null);
    await render();
    validate.mockReturnValue("名称无效");
    await render();
    expect(field.input.error_message).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
