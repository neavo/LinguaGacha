import { defineConfig } from "electron-vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

import { frontend_resolve_alias, project_path } from "./project-paths";
import { renderer_runtime_reload } from "./renderer-runtime-reload";
import { image_text_renderer_plugin } from "./image-text-renderer-plugin";

export default defineConfig(({ command }) => {
  // 开发进程持续读取这些产物，发行构建必须使用独立输出。
  const output_root = command === "serve" ? "build/dev" : "build";
  const desktop_dist_dir = project_path(output_root, "dist-electron");
  return {
    main: {
      plugins: [
        image_text_renderer_plugin(),
        {
          name: "remove-electron-vite-esm-shim",
          configResolved(config) {
            // Rolldown 已处理 CommonJS。electron-vite 6 在分包后注入的 require 会与 fflate 自身的声明冲突。
            const plugins = config.plugins as Plugin[];
            const index = plugins.findIndex((plugin) => plugin.name === "vite:esm-shim");
            if (index >= 0) plugins.splice(index, 1);
          },
        },
      ],
      build: {
        outDir: desktop_dist_dir,
        rolldownOptions: {
          input: {
            index: project_path("src/index.ts"),
            "backend-runtime-worker-entry": project_path(
              "src/backend/bootstrap/backend-runtime-worker-entry.ts",
            ),
            "game-prepare-worker-entry": project_path(
              "src/backend/file/shared/game/prepare-worker-entry.ts",
            ),
            "compute-worker-entry": project_path("src/backend/worker/compute-worker-entry.ts"),
            "planning-worker-entry": project_path(
              "src/backend/batch-translation/planning/planning-worker-entry.ts",
            ),
            "work-unit-worker-entry": project_path(
              "src/backend/batch-translation/work-unit/work-unit-worker-entry.ts",
            ),
          },
          output: {
            entryFileNames: "[name].js",
          },
        },
      },
    },
    preload: {
      build: {
        outDir: desktop_dist_dir,
        emptyOutDir: false,
        rolldownOptions: {
          input: {
            preload: project_path("src/gui/preload/index.ts"),
          },
          output: {
            format: "cjs",
            entryFileNames: "preload.cjs",
          },
        },
      },
    },
    renderer: {
      root: project_path("src/frontend"),
      experimental: {
        renderBuiltUrl(filename, { type, hostType }) {
          // 发行 CSS 从 ASAR 外加载与 PDF 共用的字体，开发服务器仍使用 public。
          if (type === "public" && filename.startsWith("fonts/")) {
            return (hostType === "css" ? "../../../../" : "../../../") + filename;
          }
          return { relative: true };
        },
      },
      publicDir: project_path("public"),
      server: {
        host: "127.0.0.1",
      },
      resolve: {
        alias: frontend_resolve_alias,
      },
      plugins: [
        renderer_runtime_reload(),
        react(),
        tailwindcss(),
        {
          name: "katex-woff2",
          enforce: "pre",
          transform(css, id) {
            if (id.endsWith("/katex/dist/katex.min.css"))
              return css.replace(
                /,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/gu,
                "",
              );
          },
        },
      ],
      build: {
        outDir: project_path(output_root, "dist"),
        rolldownOptions: {
          input: {
            index: project_path("src/frontend/index.html"),
            logs: project_path("src/frontend/log-window.html"),
          },
        },
      },
    },
  };
});
