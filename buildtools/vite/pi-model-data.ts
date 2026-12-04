import { readFileSync } from "node:fs";

import { project_path } from "./project-paths.js";

const manifest = JSON.parse(
  readFileSync(
    project_path("node_modules/@earendil-works/pi-ai/dist/providers/data/.manifest.json"),
    "utf8",
  ),
) as { generatedAt: string };

/** 构建期固化目录时间，运行时代码无需导入完整供应商目录。 */
export const pi_model_data_generated_at = Date.parse(manifest.generatedAt);
