import { useEffect, useState, type JSX } from "react";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { WindowVisualProviders } from "@frontend/app/appearance/window-visual-providers";
import { LogWindowPage } from "@frontend/pages/log-window-page/page";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import {
  normalize_app_language,
  resolve_system_app_language,
  resolve_app_locale,
  type AppLanguage,
} from "@domain/app-language";

const LOG_WINDOW_APP_LANGUAGE_STORAGE_KEY = "lg-log-window-app-language"; // 日志窗口不启动主运行态，首屏语言用独立缓存兜底

type LogWindowSettingsPayload = {
  settings?: {
    app_language?: unknown;
  };
};

/** 日志窗口首帧使用本地语言偏好，随后读取后端设置。 */
function read_initial_log_window_app_language(): AppLanguage {
  const stored_language = window.localStorage.getItem(LOG_WINDOW_APP_LANGUAGE_STORAGE_KEY);
  return stored_language === null
    ? resolve_system_app_language(window.navigator.languages)
    : normalize_app_language(stored_language);
}

/** 日志窗口独立读取语言和日志流。 */
export default function LogWindowApp(): JSX.Element {
  const [app_language, set_app_language] = useState<AppLanguage>(() =>
    read_initial_log_window_app_language(),
  );

  useEffect(() => {
    let is_disposed = false;

    // 日志窗口只轻量读取一次设置语言，不订阅 project/task 主事件流
    void api_fetch<LogWindowSettingsPayload>("/api/settings/app", {})
      .then((payload) => {
        if (is_disposed) {
          return;
        }
        const next_app_language = normalize_app_language(payload.settings?.app_language);
        window.localStorage.setItem(LOG_WINDOW_APP_LANGUAGE_STORAGE_KEY, next_app_language);
        set_app_language(next_app_language);
      })
      .catch(() => undefined); // 设置读取失败时保留首屏兜底语言，日志流本身不受影响

    return () => {
      is_disposed = true;
    };
  }, []);

  return (
    <LocaleProvider locale={resolve_app_locale(app_language)}>
      <WindowVisualProviders>
        <LogWindowPage />
      </WindowVisualProviders>
    </LocaleProvider>
  );
}
