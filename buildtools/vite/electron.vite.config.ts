import { defineConfig } from "electron-vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

import { pi_model_data_generated_at } from "./pi-model-data";
import { project_path } from "./project-paths";
import { renderer_runtime_reload } from "./renderer-runtime-reload";
import { image_text_renderer_plugin } from "./image-text-renderer-plugin";

export default defineConfig(({ command }) => {
  // 开发进程持续读取这些产物，发行构建必须使用独立输出。
  const output_root = command === "serve" ? "build/dev" : "build";
  const desktop_dist_dir = project_path(output_root, "dist-electron"); // main 与 preload 共用桌面端产物目录
  const minify = command === "build"; // 仅发行构建启用压缩，开发态保留源码便于调试
  // Node 默认 assert 依赖源码行生成诊断；main 只保留换行，其余生产压缩照常执行。
  const main_minify = minify
    ? { compress: true, mangle: true, codegen: { removeWhitespace: false } }
    : false;
  return {
    main: {
      define: {
        __PI_MODEL_DATA_GENERATED_AT__: JSON.stringify(pi_model_data_generated_at),
      },
      plugins: [
        image_text_renderer_plugin({ minify }),
        {
          name: "lg-remove-electron-vite-esm-shim",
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
        minify: false, // 禁用 Vite 默认压缩，改由下方 Rolldown 细粒度配置接管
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
            "work-unit-worker-entry": project_path(
              "src/backend/batch-translation/work-unit/work-unit-worker-entry.ts",
            ),
          },
          output: {
            entryFileNames: "[name].js",
            minify: main_minify,
          },
        },
      },
    },
    preload: {
      build: {
        outDir: desktop_dist_dir,
        emptyOutDir: false, // 与 main 共用输出目录，避免清空 main 产物
        minify,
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
        tsconfigPaths: true, // 沿根 tsconfig.json 的 references 解析别名，与 TypeScript 共用唯一真源
      },
      plugins: [
        renderer_runtime_reload(),
        react(),
        tailwindcss(),
        {
          // Electron Chromium 原生支持 woff2；预处理阶段剔除 woff/ttf，避免多余字体进入产物。
          name: "lg-katex-woff2",
          enforce: "pre",
          transform: {
            filter: { id: /\/katex\/dist\/katex\.min\.css$/ },
            handler(css) {
              return css.replace(
                /,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/gu,
                "",
              );
            },
          },
        },
      ],
      build: {
        outDir: project_path(output_root, "dist"),
        minify,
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
