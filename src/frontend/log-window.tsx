import { mount_window } from "./mount-window";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { WindowVisualProviders } from "@frontend/app/appearance/window-visual-providers";
import { LogWindowPage } from "@frontend/pages/log-window-page/page";
import { resolve_app_locale } from "@domain/app-language";

mount_window(
  <LocaleProvider locale={resolve_app_locale(window.desktopApp.initialAppLanguage)}>
    <WindowVisualProviders>
      <LogWindowPage />
    </WindowVisualProviders>
  </LocaleProvider>,
);
