import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { prune_deployed_package_files } from "./package-files.mjs";

/** 随包 npm CLI 保持原始目录结构，命令包装器在 bin 目录中引用它。 */
export async function deploy_agent_npm_cli({ root, output }) {
  await cp(path.join(root, "node_modules/npm"), output, { recursive: true });
}

/** 构建首次初始化 userdata/node 的完整、可搬移模板。 */
export async function build_agent_node_seed({ root, output, names, lock, manifest, runNpm }) {
  await mkdir(output, { recursive: true });
  const dependencies = Object.fromEntries(
    names.map((name) => [name, lock.packages[`node_modules/${name}`].version]),
  );
  await writeFile(
    path.join(output, "package.json"),
    JSON.stringify(
      {
        name: "lg-agent-node",
        private: true,
        type: "module",
        dependencies,
        overrides: manifest.overrides,
      },
      null,
      2,
    ),
  );
  await cp(path.join(root, "package-lock.json"), path.join(output, "package-lock.json"));
  await runNpm(output, [
    "install",
    "--package-lock-only",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  await runNpm(output, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  await prune_deployed_package_files(output);
}
