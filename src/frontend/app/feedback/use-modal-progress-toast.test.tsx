import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { read_progress_toast } from "./desktop-toast";
import { useModalProgressToast } from "./use-modal-progress-toast";

/** 只驱动读取生命周期，展示时序由通知层验证。 */
function Host({ active }: { active: boolean }) {
  useModalProgressToast(active, "读取");
  return null;
}

it("读取结束和页面卸载都会释放模态提示", async () => {
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Host active />));
    expect(read_progress_toast()?.presentation).toBe("modal");
    await act(async () => root.render(<Host active={false} />));
    expect(read_progress_toast()).toBeNull();
    await act(async () => root.render(<Host active />));
  } finally {
    await act(async () => root.unmount());
  }
  expect(read_progress_toast()).toBeNull();
});
