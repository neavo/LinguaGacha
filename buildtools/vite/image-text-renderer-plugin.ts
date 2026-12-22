import { build, type Plugin } from "vite";

import { project_path } from "./project-paths.js";

const VIRTUAL_ID = "virtual:image-text-renderer"; // 虚拟模块导入标识
const RESOLVED_ID = `\0${VIRTUAL_ID}`; // 以空字符前缀标记已解析的虚拟模块
const VIRTUAL_ID_FILTER = new RegExp(`^${VIRTUAL_ID}$`); // Rust 侧仅拦截虚拟模块导入
const RESOLVED_ID_FILTER = new RegExp(`^${RESOLVED_ID}$`); // Rust 侧仅拦截已解析的虚拟模块
const ENTRY = project_path("src/native/image-text-renderer.ts"); // 排版器浏览器端入口

/** 将 Chromium 排版器编译为 IIFE 字符串，主进程无需读取外置脚本。 */
export function image_text_renderer_plugin({ minify = false }: { minify?: boolean } = {}): Plugin {
  return {
    name: "lg-image-text-renderer",
    resolveId: {
      filter: { id: VIRTUAL_ID_FILTER },
      handler() {
        return RESOLVED_ID;
      },
    },
    load: {
      filter: { id: RESOLVED_ID_FILTER },
      async handler() {
        const result = await build({
          configFile: false,
          logLevel: "silent",
          publicDir: false,
          build: {
            write: false,
            target: "chrome160", // 内嵌构建无 electron-vite 宿主，显式对齐 Electron 46 内置 Chromium
            minify,
            lib: {
              entry: ENTRY,
              formats: ["iife"],
              name: "ImageTextRenderer",
            },
            rolldownOptions: { platform: "browser" },
          },
        });
        // Vite 的返回类型包含未启用的 watch 模式；这里只消费内存构建产物。
        const outputs = Array.isArray(result) ? result : [result];
        const chunk = outputs
          .flatMap((output) => ("output" in output ? output.output : []))
          .find((item) => item.type === "chunk");
        if (!chunk) throw new Error("Image text renderer build produced no script.");
        for (const file of chunk.moduleIds) {
          if (!file.startsWith("\0")) this.addWatchFile(file); // 追踪排版器源码依赖，确保开发态修改后重编
        }
        return `export default ${JSON.stringify(chunk.code)};`;
      },
    },
  };
}
