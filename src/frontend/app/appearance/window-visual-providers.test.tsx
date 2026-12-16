import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { LocaleContext } from "@frontend/app/locale/locale-context";
import { WindowVisualProviders } from "./window-visual-providers";

vi.mock("./appearance-provider", () => ({ AppearanceProvider: "div" }));

it("页面首次挂载时发出的通知能到达窗口宿主", async () => {
  function Page(): null {
    useEffect(() => {
      push_toast("info", "首次加载");
    }, []);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <LocaleContext value={{ locale: "zh-CN", t: (key) => key }}>
          <WindowVisualProviders>
            <Page />
          </WindowVisualProviders>
        </LocaleContext>,
      ),
    );
    expect(document.body.textContent).toContain("首次加载");
  } finally {
    await act(async () => root.unmount());
  }
});
