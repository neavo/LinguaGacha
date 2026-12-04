import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { keep_deployed_package_path } from "./package-files.mjs";

// Node 使用原生绑定，浏览器与 workerd 的回退文件不随桌面应用部署。
const OXC_WEB_FILES = new Set([
  "parser.wasm32-wasip1.wasm",
  "parser.wasm32-wasip1.workerd.mjs",
  "src-js/wasm.js",
  "src-js/webcontainer-fallback.cjs",
]);

/** npm 解析并复制架构无关的 Backend 解析器依赖闭包，Python 语法包只保留实际消费的 WASM。 */
export async function deploy_backend_parsers({ root, output, names, runNpm }) {
  const selected = `:root > :is(${names.map((name) => `[name=${JSON.stringify(name)}]`).join(",")})`;
  const packages = JSON.parse(
    await runNpm(root, ["query", `${selected}, ${selected} *`, "--json"]),
  );
  await mkdir(output, { recursive: true });
  for (const pkg of packages) {
    if (pkg.os || pkg.cpu) continue; // 平台原生绑定由 afterPack 按目标架构部署
    const source = path.resolve(root, pkg.location);
    await cp(source, path.join(output, pkg.location), {
      recursive: true,
      filter: (entry) => {
        const packagePath = path.relative(source, entry).split(path.sep).join("/");
        if (pkg.name === "web-tree-sitter" && packagePath === "debug") return false;
        if (pkg.name === "oxc-parser" && OXC_WEB_FILES.has(packagePath)) return false;
        return packagePath !== "node_modules" && keep_deployed_package_path(packagePath);
      },
    });
  }
  const grammarDirectory = path.join(output, "node_modules/tree-sitter-python");
  await mkdir(grammarDirectory, { recursive: true });
  await cp(
    path.join(root, "node_modules/tree-sitter-python/package.json"),
    path.join(grammarDirectory, "package.json"),
  );
  await cp(
    path.join(root, "node_modules/tree-sitter-python/tree-sitter-python.wasm"),
    path.join(grammarDirectory, "tree-sitter-python.wasm"),
  );
  await writeFile(
    path.join(output, "package.json"),
    JSON.stringify({ name: "lg-backend-parsers", private: true, type: "module" }, null, 2),
  );
}
