import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { keep_deployed_package_path } from "./package-files.mjs";

/** npm 解析并复制 Backend 解析器依赖闭包，Python 语法包只保留实际消费的 WASM。 */
export async function deploy_backend_parsers({ root, output, names, runNpm }) {
  const selected = `:root > :is(${names.map((name) => `[name=${JSON.stringify(name)}]`).join(",")})`;
  const packages = JSON.parse(
    (await runNpm(root, ["query", `${selected}, ${selected} *`, "--json"])).toString(),
  );
  await mkdir(output, { recursive: true });
  for (const pkg of packages) {
    const source = path.resolve(root, pkg.location);
    await cp(source, path.join(output, pkg.location), {
      recursive: true,
      filter: (entry) => {
        const packagePath = path.relative(source, entry).split(path.sep).join("/");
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
