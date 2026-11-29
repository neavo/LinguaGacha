import { parentPort, workerData } from "node:worker_threads";

import { is_app_language } from "../../domain/app-language";
import type { AppResources } from "../../native/app-resources";
import { run_backend_runtime } from "./backend-runtime";

// 入口只收窄 `workerData`。`backend-runtime` 负责生命周期和协议处理。
if (parentPort === null) {
  throw new Error("Backend runtime worker is missing parentPort.");
}

const data = workerData as {
  appRoot: string;
  resources: AppResources;
  defaultAppLanguage: unknown;
};
const defaultAppLanguage = data.defaultAppLanguage;
if (!is_app_language(defaultAppLanguage)) {
  throw new Error("Backend runtime worker is missing a valid defaultAppLanguage.");
}

void run_backend_runtime({
  defaultAppLanguage,
  appRoot: data.appRoot,
  resources: data.resources,
  moduleUrl: import.meta.url,
  port: parentPort,
});
