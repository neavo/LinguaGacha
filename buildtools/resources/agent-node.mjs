import { cp } from "node:fs/promises";
import path from "node:path";
import { keep_deployed_package_path } from "./package-files.mjs";

/** 随包 npm CLI 保持原始目录结构，命令包装器在 bin 目录中引用它。 */
export async function deploy_agent_npm_cli({ root, output }) {
  const source = path.join(root, "node_modules/npm");
  await cp(source, output, {
    recursive: true,
    filter: (entry) =>
      keep_deployed_package_path(path.relative(source, entry).split(path.sep).join("/")),
  });
}
