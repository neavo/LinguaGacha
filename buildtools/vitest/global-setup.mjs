import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build_resources } from "../resources/build.mjs";

/** 每次测试运行独占资源目录，测试只读共享产物，修改部署内容的场景自行复制。 */
export default async function setup(project) {
  const deployed = process.env.LINGUAGACHA_TEST_RESOURCES;
  if (deployed) {
    project.provide("appResources", resolve_resources(path.resolve(deployed)));
    return;
  }
  const root = project.config.root;
  const resources = await mkdtemp(path.join(os.tmpdir(), "lg-test-resources-"));
  const backend_parsers = path.join(resources, "backend-parsers");
  const cleanup = () => rm(resources, { recursive: true, force: true }); // 只回收本次创建的资源。
  try {
    if (project.name === "integration") {
      await build_resources({ root, output: resources, development: true });
      await cp(path.join(root, "public/fonts"), path.join(resources, "fonts"), { recursive: true });
    } else {
      // 普通测试只消费解析器和语法 WASM，避免完整部署的准备开销。
      await mkdir(path.join(backend_parsers, "node_modules/tree-sitter-python"), {
        recursive: true,
      });
      await cp(
        path.join(root, "node_modules/web-tree-sitter"),
        path.join(backend_parsers, "node_modules/web-tree-sitter"),
        { recursive: true },
      );
      await cp(
        path.join(root, "node_modules/tree-sitter-python/package.json"),
        path.join(backend_parsers, "node_modules/tree-sitter-python/package.json"),
      );
      await cp(
        path.join(root, "node_modules/tree-sitter-python/tree-sitter-python.wasm"),
        path.join(backend_parsers, "node_modules/tree-sitter-python/tree-sitter-python.wasm"),
      );
      await writeFile(
        path.join(backend_parsers, "package.json"),
        JSON.stringify({ name: "lg-backend-parsers", private: true, type: "module" }, null, 2),
      );
    }
    project.provide("appResources", resolve_resources(resources));
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** 测试与生产使用同一资源字段形状，普通项目只实际准备自身消费的目录。 */
function resolve_resources(root) {
  return {
    builtinRoot: path.join(root, "builtin"),
    fontsDirectory: path.join(root, "fonts"),
    binDirectory: path.join(root, "bin"),
    backendParsersDirectory: path.join(root, "backend-parsers"),
    agentNodeSeedDirectory: path.join(root, "agent-node-seed"),
    agentNpmCliDirectory: path.join(root, "agent-npm-cli"),
    agentRuntimeDirectory: path.join(root, "agent-runtime"),
  };
}
