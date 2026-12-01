import {
  type JSX,
  useSyncExternalStore,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import type { ResolvedThemeMode } from "@gui/bridge-types";
import {
  type ThemePreference,
  type FontPreference,
  type AppearanceContextValue,
  AppearanceContext,
  normalize_font_size,
  type FontSizePreference,
} from "./appearance-context";

const FONT_SIZE_STORAGE_KEY = "lg-font-size"; // 本机窗口共用的字体大小偏好
const THEME_STORAGE_KEY = "lg-theme-mode"; // 跨窗口持久化契约
const FONT_FAMILY_STORAGE_KEY = "lg-base-font-mode"; // 沿用 enabled / disabled 存储值，避免迁移既有偏好

/** 将存储的主题名收窄为应用支持的三种偏好。 */
function normalize_theme_preference(theme: string | null): ThemePreference {
  if (theme === "light" || theme === "dark" || theme === "system") {
    return theme;
  }
  return "system";
}

const SYSTEM_THEME_QUERY = "(prefers-color-scheme: dark)";
/** 跟随系统配色，窗口卸载时移除媒体查询订阅。 */
function subscribe_system_theme(notify: () => void): () => void {
  const query = window.matchMedia(SYSTEM_THEME_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}
function system_is_dark(): boolean {
  return window.matchMedia(SYSTEM_THEME_QUERY).matches;
}

/** 解析本机主题与字体偏好，投影到页面和宿主。 */
export function AppearanceProvider({ children }: { children: ReactNode }): JSX.Element {
  const [theme_preference, set_theme] = useState(() =>
    normalize_theme_preference(localStorage.getItem(THEME_STORAGE_KEY)),
  );
  const system_dark = useSyncExternalStore(subscribe_system_theme, system_is_dark);
  const resolved_theme: ResolvedThemeMode =
    theme_preference === "system" ? (system_dark ? "dark" : "light") : theme_preference;
  const [font_preference, set_font] = useState<FontPreference>(() =>
    localStorage.getItem(FONT_FAMILY_STORAGE_KEY) === "disabled" ? "system" : "lg-base",
  );
  const [font_size_preference, set_size] = useState<FontSizePreference>(() =>
    normalize_font_size(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY)),
  );
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", resolved_theme === "dark");
    root.classList.toggle("light", resolved_theme === "light");
    root.style.colorScheme = resolved_theme;

    root.dataset.lgFontSize = font_size_preference;
    root.dataset.lgBaseFont = font_preference === "lg-base" ? "enabled" : "disabled";
  }, [resolved_theme, font_size_preference, font_preference]);

  useEffect(() => {
    // 其他窗口的变更只更新显示；只有发起修改的窗口写入存储。
    function handle_storage(event: StorageEvent): void {
      if (event.key === THEME_STORAGE_KEY || event.key === null)
        set_theme(normalize_theme_preference(event.newValue));
      if (event.key === FONT_SIZE_STORAGE_KEY || event.key === null) {
        set_size(normalize_font_size(event.newValue));
      }
      if (event.key === FONT_FAMILY_STORAGE_KEY || event.key === null) {
        set_font(event.newValue === "disabled" ? "system" : "lg-base");
      }
    }

    window.addEventListener("storage", handle_storage);
    return () => {
      window.removeEventListener("storage", handle_storage);
    };
  }, []);

  useEffect(() => {
    // 宿主只消费最终明暗状态，不承担 system 偏好的解析和持久化。
    window.desktopApp.setTitleBarTheme(resolved_theme);
  }, [resolved_theme]);

  const value: AppearanceContextValue = {
    theme_preference,
    resolved_theme,
    font_preference,
    font_size_preference,
    set_font_size_preference(size) {
      localStorage.setItem(FONT_SIZE_STORAGE_KEY, size);
      set_size(size);
    },
    set_theme_preference(preference) {
      localStorage.setItem(THEME_STORAGE_KEY, preference);
      set_theme(preference);
    },
    set_font_preference(font) {
      localStorage.setItem(FONT_FAMILY_STORAGE_KEY, font === "lg-base" ? "enabled" : "disabled");
      set_font(font);
    },
  };

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}
