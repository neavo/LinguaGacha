import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { AppearanceProvider } from "@frontend/app/appearance/appearance-provider";
import { useAppearance } from "@frontend/app/appearance/appearance-context";

let system_dark = false;
const listeners = new Set<(event: MediaQueryListEvent) => void>();
const media_query = {
  get matches() {
    return system_dark;
  },
  media: "(prefers-color-scheme: dark)",
  addListener: (fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
  removeListener: (fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
  addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
  removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
} as unknown as MediaQueryList;

function set_system_theme(dark: boolean): void {
  system_dark = dark;
  for (const fn of listeners) fn(media_query as unknown as MediaQueryListEvent);
}

describe("AppearanceProvider", () => {
  let root: Root;
  let container: HTMLDivElement;
  let api!: ReturnType<typeof useAppearance>;
  const set_title_bar_theme = vi.fn();

  function Probe() {
    api = useAppearance();
    return null;
  }

  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.classList.remove("dark", "light");
    document.documentElement.style.colorScheme = "";
    delete document.documentElement.dataset.lgBaseFont;
    delete document.documentElement.dataset.lgFontSize;
    system_dark = false;
    listeners.clear();
    set_title_bar_theme.mockReset();
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => media_query),
    );
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { setTitleBarTheme: set_title_bar_theme } }),
    );
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const mount = () =>
    act(async () =>
      root.render(
        <AppearanceProvider>
          <Probe />
        </AppearanceProvider>,
      ),
    );

  it("跟随系统主题并在显式切换后持久化，不受系统主题覆盖", async () => {
    await mount();
    expect(api).toMatchObject({
      font_preference: "lg-base",
      theme_preference: "system",
      resolved_theme: "light",
    });
    expect(document.documentElement.dataset.lgBaseFont).toBe("enabled");
    expect(set_title_bar_theme).toHaveBeenLastCalledWith("light");

    await act(async () => set_system_theme(true));
    expect(api.resolved_theme).toBe("dark");
    expect(set_title_bar_theme).toHaveBeenLastCalledWith("dark");

    await act(async () => api.set_theme_preference("light"));
    expect(window.localStorage.getItem("lg-theme-mode")).toBe("light");
    expect(api.resolved_theme).toBe("light");
    expect(set_title_bar_theme).toHaveBeenLastCalledWith("light");
  });

  it("恢复并持久化字号偏好，响应跨窗口 storage 同步与非法值/清除回退", async () => {
    window.localStorage.setItem("lg-font-size", "largest");
    await mount();
    expect(document.documentElement.dataset.lgFontSize).toBe("largest");

    await act(async () => api.set_font_size_preference("larger"));
    expect(window.localStorage.getItem("lg-font-size")).toBe("larger");

    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "lg-theme-mode", newValue: "dark" }));
      window.dispatchEvent(
        new StorageEvent("storage", { key: "lg-base-font-mode", newValue: "disabled" }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", { key: "lg-font-size", newValue: "invalid" }),
      );
    });
    expect(api.resolved_theme).toBe("dark");
    expect(api.font_preference).toBe("system");
    expect(document.documentElement.dataset.lgBaseFont).toBe("disabled");
    expect(document.documentElement.dataset.lgFontSize).toBe("normal");

    window.localStorage.clear();
    await act(async () => window.dispatchEvent(new StorageEvent("storage", { key: null })));
    expect(document.documentElement.dataset.lgFontSize).toBe("normal");
  });
});
