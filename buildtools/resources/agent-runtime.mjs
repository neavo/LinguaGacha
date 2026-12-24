import { mkdir, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { build } from "vite";

// 公开 SDK 与私有入口必须共享同一构建图，才能共享进程绑定的模块级状态。
const AGENT_SDK_PACKAGES = [
  { name: "@lg/generic", entries: { index: "src/backend/agent/generic/index.ts" } },
  { name: "@lg/project", entries: { index: "src/backend/agent/project/index.ts" } },
  {
    name: "@lg/utils",
    entries: {
      "literal-matcher": "src/shared/text/literal-matcher.ts",
      downloader: "src/native/downloader.ts",
      fs: "src/native/workspace-fs.ts",
      json: "src/shared/utils/json-tool.ts",
    },
  },
  { name: "@lg/uv", entries: { index: "src/backend/agent/uv/index.ts" } },
  { name: "@lg/npm", entries: { index: "src/backend/agent/npm/index.ts" } },
  { name: "@lg/image", entries: { index: "src/backend/agent/image/index.ts" } },
  { name: "@lg/media", entries: { index: "src/backend/agent/media/index.ts" } },
  { name: "@lg/search", entries: { index: "src/backend/agent/search/index.ts" } },
  { name: "@lg/pdf", entries: { index: "src/backend/agent/pdf/index.ts" } },
];

/** Agent 代码目录由一次 Vite 构建完整拥有，每次都整体重建。 */
export async function build_agent_runtime({ root, output, minify }) {
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await writeFile(
    path.join(output, "package.json"),
    JSON.stringify({ name: "lg-agent-runtime", private: true, type: "module" }, null, 2),
  );
  const entries = {
    bootstrap: "src/backend/agent/workspace/runtime/bootstrap.ts",
    prepare: "src/backend/agent/node/prepare.ts",
  };
  for (const { name, entries: packageEntries } of AGENT_SDK_PACKAGES) {
    const directory = path.join(output, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify(
        {
          name,
          private: true,
          type: "module",
          exports: Object.fromEntries(
            Object.keys(packageEntries).map((entry) => [
              entry === "index" ? "." : `./${entry}`,
              `./${entry}.mjs`,
            ]),
          ),
        },
        null,
        2,
      ),
    );
    for (const [entry, source] of Object.entries(packageEntries))
      entries[`node_modules/${name}/${entry}`] = source;
  }
  await build({
    configFile: false,
    resolve: { conditions: ["node"], mainFields: ["module", "main"] },
    publicDir: false,
    build: {
      target: "node26",
      outDir: output,
      emptyOutDir: false,
      minify,
      lib: {
        entry: Object.fromEntries(
          Object.entries(entries).map(([name, file]) => [name, path.join(root, file)]),
        ),
        formats: ["es"],
        fileName: (_format, name) => `${name}.mjs`,
      },
      rolldownOptions: {
        platform: "node",
        external: [...builtinModules, /^node:/u],
        output: { chunkFileNames: "[name]-[hash].mjs" },
      },
    },
  });
}
