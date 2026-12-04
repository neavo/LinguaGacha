import { fileURLToPath } from "node:url";
import path from "node:path";
import { build, type Plugin } from "vite";

const VIRTUAL_ID = "virtual:image-text-renderer";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;
const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** 将 Chromium 排版器编译为 IIFE 字符串，主进程无需读取外置脚本。 */
export function image_text_renderer_plugin(root = PROJECT_ROOT): Plugin {
  const entry = path.join(root, "src/native/image-text-renderer.ts");
  let minify = false;
  return {
    name: "linguagacha-image-text-renderer",
    configResolved(config) {
      minify = config.command === "build";
    },
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID;
    },
    async load(id) {
      if (id !== RESOLVED_ID) return;
      const result = await build({
        configFile: false,
        logLevel: "silent",
        publicDir: false,
        build: {
          write: false,
          target: "chrome160",
          minify,
          lib: {
            entry,
            formats: ["iife"],
            name: "ImageTextRenderer",
            fileName: () => "image-text-renderer.js",
          },
          rolldownOptions: { platform: "browser" },
        },
      });
      // Vite 的返回类型包含未启用的 watch 模式；这里只消费内存构建产物。
      const outputs = Array.isArray(result) ? result : [result];
      const chunk = outputs
        .flatMap((output) => ("output" in output ? output.output : []))
        .find((item) => item.type === "chunk");
      if (chunk?.type !== "chunk") throw new Error("Image text renderer build produced no script.");
      for (const file of chunk.moduleIds) {
        if (!file.startsWith("\0")) this.addWatchFile(file);
      }
      return `export default ${JSON.stringify(chunk.code)};`;
    },
  };
}
