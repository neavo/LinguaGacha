import { app } from "electron";

import { resolve_app_locale, resolve_system_app_language } from "../domain/app-language";

/** 必须在 Electron ready 前固定启动语言，Chromium 会在启动时选取语言包。 */
export function configure_app_locale(): void {
  const locale = resolve_app_locale(resolve_system_app_language(app.getPreferredSystemLanguages()));
  app.commandLine.appendSwitch("lang", locale);
}
