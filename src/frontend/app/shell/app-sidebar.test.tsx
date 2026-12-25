import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppLanguage } from "@domain/app-language";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { AppSidebar } from "./app-sidebar";

vi.mock("./app-appearance-menu", () => ({ AppAppearanceMenu: () => null }));
vi.mock("./project-sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./project-sidebar")>()),
  ProjectSidebar: () => null,
}));
const request_open = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/session/project-lifecycle/project-lifecycle-context", () => ({
  useProjectLifecycle: () => ({ busy: false, request_open }),
}));

describe("AppSidebar", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    container.remove();
    window.localStorage.removeItem("lg-sidebar-width");
  });

  const render_sidebar = (options: Partial<ComponentProps<typeof AppSidebar>> = {}) =>
    act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <AppSidebar
              groups={[]}
              selected_route="agent"
              app_language="ZH"
              is_language_updating={false}
              show_log_badge={false}
              profile_label_key="app.profile.status"
              profile_tooltip_key="app.profile.status_tooltip"
              is_profile_update_available={false}
              on_select_route={vi.fn()}
              on_open_logs={vi.fn()}
              on_select_app_language={vi.fn()}
              on_profile_action={vi.fn()}
              {...options}
            />
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );

  it("选择界面语言提交持久化编码，底部拖放工程文件交由打开流程处理", async () => {
    const selected: AppLanguage[] = [];
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { getPathForFile: (f) => `E:/${f.name}` } }),
    );
    await render_sidebar({
      on_select_app_language: (lang) => selected.push(lang),
      projects: { project_view_active: false, select: vi.fn() },
    });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click(),
    );
    const ja = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (opt) => opt.textContent?.trim() === "日本語",
    )!;
    await act(async () => ja.click());
    expect(selected).toEqual(["JA"]);

    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      value: { types: ["Files"], files: [new File([], "工程.LG")] },
    });
    await act(async () => container.querySelector("footer")!.dispatchEvent(drop));
    expect(request_open).toHaveBeenCalledExactlyOnceWith("E:/工程.LG");
  });

  it("侧栏默认使用最小宽度，并持久化恢复键盘调整后的宽度", async () => {
    await render_sidebar();
    const read_resize = () => container.querySelector('[role="separator"][tabindex="0"]')!;
    const narrowest = read_resize().getAttribute("aria-valuemin");
    const widest = read_resize().getAttribute("aria-valuemax");
    expect(read_resize().getAttribute("aria-valuenow")).toBe(narrowest);

    await act(async () =>
      read_resize().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    expect(read_resize().getAttribute("aria-valuenow")).toBe(widest);

    await act(async () => root.unmount());
    root = createRoot(container);
    await render_sidebar();
    expect(read_resize().getAttribute("aria-valuenow")).toBe(widest);
    await act(async () =>
      read_resize().dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })),
    );
    expect(read_resize().getAttribute("aria-valuenow")).toBe(narrowest);
  });
});
