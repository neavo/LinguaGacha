import { app } from "electron";

import { resolve_app_locale, resolve_system_app_language } from "../domain/app-language";

/** 必须在 Electron ready 前固定启动语言；独立于 `app_language` 仅从发行语言匹配系统偏好，避免手动覆盖安装残留的语言包被选中。 */
export function configure_app_locale(): void {
  const locale = resolve_app_locale(resolve_system_app_language(app.getPreferredSystemLanguages()));
  app.commandLine.appendSwitch("lang", locale);
}
