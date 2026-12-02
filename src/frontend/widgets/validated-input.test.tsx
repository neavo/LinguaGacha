import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import { ValidatedInput } from "./validated-input";

it("提交时定位到后缀之前的图标，继续输入收起提示，再次提交可重新展开", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (message: string | null, reveal: number) =>
    act(async () =>
      root.render(
        <TooltipProvider>
          <ValidatedInput suffix=".lg" error_message={message} reveal={reveal} />
        </TooltipProvider>,
      ),
    );
  try {
    await render(null, 0);
    const input = container.querySelector("input")!;
    input.focus();
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    await render("请输入名称", 1);
    expect(container.querySelector('button[aria-label="请输入名称"] + span')?.textContent).toBe(
      ".lg",
    );
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("请输入名称");
    await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await render("请输入名称", 2);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("请输入名称");
    await act(async () =>
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    );
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await render(null, 0);
    expect(container.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
