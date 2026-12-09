import path from "node:path";

import {
  find_pattern_errors,
  is_test_file,
  is_typescript_source,
  index_source_module_paths,
} from "./core.mjs";

const HOST_MODULES = new Set([
  "fs",
  "sqlite",
  "child_process",
  "worker_threads",
  "cluster",
  "net",
  "http",
  "https",
  "tls",
  "dgram",
  "electron",
  "react",
  "react-dom",
]);
const APPLICATION_LAYERS = new Set(["backend", "frontend", "gui", "native", "cli", "test"]);

/** 基础层约束真实宿主依赖；纯计算、协议类型和可移植标准 API 可继续共享。 */
export function create_shared_boundary_rules() {
  return [
    {
      name: "渲染进程依赖",
      check(context) {
        const sources = index_source_module_paths(
          context.files.filter((file) => !is_test_file(file)),
        );
        const seen = new Set();
        const errors = [];
        function visit(file) {
          if (seen.has(file)) return;
          seen.add(file);
          for (const entry of context.read_runtime_imports(file)) {
            if (/^typebox(?:\/|$)/u.test(entry.specifier))
              errors.push({
                relative_path: context.relative_path(file),
                line: entry.line,
                message: "渲染进程运行依赖不得引入 TypeBox",
              });
            const target = sources.get(context.resolve_import(file, entry.specifier));
            if (target) visit(target);
          }
        }
        for (const file of sources.values())
          if (context.relative_path(file).startsWith("src/frontend/")) visit(file);
        return errors;
      },
    },
    {
      name: "基础层依赖",
      /** 在共享声明与实现中检查应用依赖和宿主能力。 */
      check(context) {
        const errors = [];
        for (const file of context.files.filter(
          (file) => is_typescript_source(file) && !is_test_file(file),
        )) {
          const relative_path = context.relative_path(file);
          if (!/^src\/(domain|shared)\//u.test(relative_path)) continue;
          for (const entry of context.read_imports(file)) {
            const target = context.resolve_import(file, entry.specifier);
            const layer = target === null ? null : context.relative_path(target).split("/")[1];
            const package_name = entry.specifier.replace(/^node:/u, "").split("/")[0];
            if (APPLICATION_LAYERS.has(layer) || HOST_MODULES.has(package_name)) {
              errors.push({
                relative_path,
                line: entry.line,
                message: "基础契约只能消费纯规则与数据能力，宿主及应用实现由对应入口拥有",
              });
            }
          }
        }
        return errors;
      },
    },
    {
      name: "数据库迁移加载边界",
      /** 沿数据库迁移的运行依赖检查加载范围。 */
      check(context) {
        const source_files = index_source_module_paths(
          context.files.filter((file) => !is_test_file(file)),
        );
        const entry = path.join(
          context.project_root,
          "src/backend/migration/database-migrations.ts",
        );
        const visited = new Set();
        const errors = [];
        /** 每个模块访问一次，覆盖转发链并终止循环依赖。 */
        function visit(file) {
          if (visited.has(file)) return;
          visited.add(file);
          for (const dependency of context.read_runtime_imports(file)) {
            const target = context.resolve_import(file, dependency.specifier);
            if (target === null) continue;
            const relative_target = context.relative_path(target);
            if (
              relative_target.startsWith("src/backend/file/") ||
              relative_target.startsWith("src/backend/project/") ||
              /^src\/backend\/migration\/project-migrations(?:\.ts)?$/u.test(relative_target)
            ) {
              errors.push({
                relative_path: context.relative_path(file),
                line: dependency.line,
                message: "数据库迁移的运行依赖只能包含存储升级能力，工程打开迁移由独立入口加载",
              });
              continue;
            }
            const source = source_files.get(target);
            if (source !== undefined) visit(source);
          }
        }
        if (source_files.has(entry)) visit(entry);
        return errors;
      },
    },
    {
      name: "集成测试归属",
      /** 真实 Electron 宿主或部署资源测试须命名为 *.integration.test.ts，避免混入普通并发阶段。 */
      check(context) {
        const electron_fixture = path.join(context.project_root, "src/test/electron-fixture"); // 统一 Electron 集成探针入口
        const direct_electron_pattern =
          /\b(?:createRequire\([^)]*\)|require)\(\s*["']electron["']\s*\)|\bLINGUAGACHA_TEST_(?:ELECTRON|RESOURCES)\b/gu; // 绕过夹具直启 Electron 或引用发行资源的模式
        const errors = [];
        for (const file of context.files.filter(
          (file) => is_typescript_source(file) && is_test_file(file),
        )) {
          const relative_path = context.relative_path(file);
          if (/\.integration\.test\.tsx?$/u.test(relative_path)) continue;
          for (const entry of context.read_imports(file)) {
            if (context.resolve_import(file, entry.specifier) === electron_fixture) {
              errors.push({
                relative_path,
                line: entry.line,
                message: "使用真实 Electron 宿主的测试必须命名为 *.integration.test.ts",
              });
            }
          }
          for (const error of find_pattern_errors(
            context.read_file(file),
            direct_electron_pattern,
            () =>
              "真实 Electron 宿主或发行资源测试必须命名为 *.integration.test.ts 并通过 src/test/electron-fixture.ts 启动",
          )) {
            errors.push({ relative_path, ...error });
          }
        }
        return errors;
      },
    },
  ];
}
