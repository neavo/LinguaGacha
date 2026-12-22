import { normalizePath, type EnvironmentModuleNode, type Plugin } from "vite";

const FULL_RELOAD_PATTERNS = [
  /\/src\/frontend\/.*-context\.ts$/, // Context 身份变更需整页重建子树
  /\/src\/frontend\/app\/(?:state|session)\/.*-store\.ts$/, // 常驻 Store 实例变更需重建运行态
  /\/src\/frontend\/app\/feedback\/desktop-toast\.ts$/, // 全局 Toast 单例变更需重建运行态
] as const;

/** Context 身份和常驻实例的实现变更需要重建窗口运行态，组件和资源仍走正常热更新。 */
export function renderer_runtime_reload(): Plugin {
  return {
    name: "lg-renderer-runtime-reload",
    apply: "serve",
    hotUpdate: {
      order: "pre",
      // 热更新先判断是否需要重建常驻实例，再交给 React 处理局部组件。
      handler({ modules, timestamp }) {
        const pending = [...modules];
        const visited = new Set<EnvironmentModuleNode>();
        // 从实际导入图回溯，覆盖 Store 捕获的函数与类，类型导入不进入运行时图。
        while (pending.length > 0) {
          const module = pending.pop()!;
          if (visited.has(module)) continue;
          visited.add(module);
          const file = normalizePath(module.file ?? ""); // 虚拟模块无磁盘路径，跳过自身匹配但继续回溯导入者
          if (FULL_RELOAD_PATTERNS.some((pattern) => pattern.test(file))) {
            // 先失效变更模块缓存，再通知窗口整页重载，并返回空数组抑制局部热更新。
            const invalidated = new Set<EnvironmentModuleNode>();
            for (const changed of modules) {
              this.environment.moduleGraph.invalidateModule(changed, invalidated, timestamp, true);
            }
            this.environment.hot.send({ type: "full-reload" });
            return [];
          }
          for (const importer of module.importers) pending.push(importer);
        }
      },
    },
  };
}
