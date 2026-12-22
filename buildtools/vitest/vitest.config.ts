import os from "node:os";
import { defineConfig } from "vitest/config";

import { image_text_renderer_plugin } from "../vite/image-text-renderer-plugin.js";
import { pi_model_data_generated_at } from "../vite/pi-model-data.js";

const INTEGRATION_TEST_PATTERN = "src/**/*.integration.test.{ts,tsx}"; // 真实 Electron 宿主或部署资源测试统一按后缀路由
const INTEGRATION_MAX_WORKERS = Math.min(4, Math.max(2, Math.floor(os.availableParallelism() / 4))); // 限制集成并发数（2~4），防 Electron 启动争抢 CPU/磁盘

export default defineConfig({
  define: {
    __PI_MODEL_DATA_GENERATED_AT__: JSON.stringify(pi_model_data_generated_at),
  },
  plugins: [image_text_renderer_plugin()], // 供导入 image-text-host 的单测加载虚拟排版器模块
  resolve: {
    tsconfigPaths: true, // 沿根 tsconfig.json 的 references 解析别名，与 TypeScript 共用唯一真源
  },
  test: {
    allowOnly: false,
    exclude: ["**/node_modules/**", "**/build/**", "**/dist/**", "**/dist-electron/**"],
    restoreMocks: true,
    setupFiles: ["./src/test/setup.ts"],
    unstubEnvs: true,
    unstubGlobals: true,
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          globalSetup: ["./buildtools/vitest/global-setup.mjs"],
          include: ["src/**/*.test.{ts,tsx}"],
          exclude: [
            "src/frontend/**/*.test.{ts,tsx}",
            "src/gui/preload/**/*.test.{ts,tsx}",
            INTEGRATION_TEST_PATTERN,
          ],
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          globalSetup: ["./buildtools/vitest/global-setup.mjs"],
          include: [INTEGRATION_TEST_PATTERN],
          // 真实 Electron 宿主与部署资源测试独占后置阶段并限制并发，避免与单测或实例间互抢 CPU 与磁盘。
          sequence: { groupOrder: 1 },
          maxWorkers: INTEGRATION_MAX_WORKERS,
          testTimeout: 30_000, // 晚于工作区执行的 15 秒取消信号，留出进程和租约收尾时间。
        },
      },
      {
        test: {
          name: "renderer",
          environment: "jsdom",
          pool: "vmForks", // 逐文件 VM 隔离并复用依赖加载，降低 DOM 测试的启动成本。
          setupFiles: ["./src/test/renderer-setup.ts"],
          include: ["src/frontend/**/*.test.{ts,tsx}", "src/gui/preload/**/*.test.{ts,tsx}"],
          exclude: [INTEGRATION_TEST_PATTERN],
          deps: {
            optimizer: {
              client: {
                enabled: true,
                // CodeMirror 扩展与状态必须共用模块实例，React 渲染也共用同一入口。
                include: [
                  "@codemirror/commands",
                  "@codemirror/lang-javascript",
                  "@codemirror/lang-json",
                  "@codemirror/lang-markdown",
                  "@codemirror/language",
                  "@codemirror/state",
                  "@codemirror/view",
                  "@base-ui/react",
                  "@streamdown/mermaid", // 图表依赖沿 Vite 的浏览器解析规则加载。
                  "react-dom",
                  "react",
                ],
              },
            },
          },
        },
      },
    ],
  },
});
