import { createRequire, findPackageJSON, isBuiltin, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SKILL_SPECIFIER_PREFIX = "@lg-skill/"; // 工作区脚本导入当前生效技能模块的保留前缀。

/** 只接受已规范化的 POSIX 包内相对路径，拒绝空串、`.`、反斜线、绝对路径与向上逃逸。 */
export function is_valid_skill_subpath(subpath: string): boolean {
  // 逐段排除盘符，Windows 的 `C:foo` 虽非绝对路径，仍会改变解析根目录。
  return (
    !/[\\\0]/u.test(subpath) &&
    subpath
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== ".." && !/^[a-z]:/iu.test(part))
  );
}

/** 按当前生效技能映射解析包根目录或包内资源的规范绝对路径。 */
export function resolve_skill_subpath(
  skill_directories: Readonly<Record<string, string>>,
  name: string,
  subpath?: string,
): string {
  const root = Object.hasOwn(skill_directories, name) ? skill_directories[name] : undefined;
  if (root === undefined) throw new Error(`Skill '${name}' is not available.`);
  if (subpath === undefined) return root;
  if (!is_valid_skill_subpath(subpath)) {
    throw new Error(`Invalid skill resource path '${subpath}' for skill '${name}'.`);
  }
  return path.join(root, subpath);
}

/** 统一构造符合当前加载方式（ESM / CJS）的模块缺失错误码。 */
function module_not_found(error: unknown, commonjs: boolean): Error {
  return Object.assign(error instanceof Error ? error : new Error(String(error)), {
    code: commonjs ? "MODULE_NOT_FOUND" : "ERR_MODULE_NOT_FOUND",
  });
}

/** 应用保留 @lg 与 @lg-skill 命名空间，工作材料与技能的第三方包归用户工程，包内依赖沿用 Node 解析。 */
export function install_workspace_module_resolution(
  agent_runtime_directory: string,
  shared_root: string,
  roots: readonly string[],
  skill_directories: Readonly<Record<string, string>>,
): void {
  const application = pathToFileURL(path.join(agent_runtime_directory, "package.json")).href;
  const shared = pathToFileURL(path.join(shared_root, "package.json")).href;
  const application_require = createRequire(application);
  const shared_require = createRequire(shared);
  const case_insensitive = process.platform === "win32";
  const normalized_roots = case_insensitive ? roots.map((root) => root.toLowerCase()) : roots;
  registerHooks({
    /** 按包归属选择安装根，包内依赖继续使用 Node 原生解析。 */
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      const bare =
        !isBuiltin(specifier) &&
        !specifier.startsWith(".") &&
        !path.isAbsolute(specifier) &&
        !specifier.startsWith("#") &&
        !URL.canParse(specifier);
      if (!bare) return nextResolve(specifier, context);
      const commonjs = context.conditions.includes("require");
      if (specifier.startsWith(SKILL_SPECIFIER_PREFIX)) {
        const [, name, ...parts] = specifier.split("/");
        try {
          const target = resolve_skill_subpath(skill_directories, name!, parts.join("/"));
          return { url: pathToFileURL(target).href, shortCircuit: true };
        } catch (error) {
          throw module_not_found(error, commonjs);
        }
      }
      const sdk = specifier.startsWith("@lg/");
      if (!sdk) {
        if (!parent) return nextResolve(specifier, context);
        const url = case_insensitive ? parent.toLowerCase() : parent;
        if (
          !normalized_roots.some((root) => url.startsWith(root)) ||
          new URL(url).pathname.includes("/node_modules/")
        )
          return nextResolve(specifier, context);
      }
      const base = sdk ? application : shared;
      // createRequire.resolve 会重入同步钩子。锚点自身交给 Node，避免递归。
      if (parent === base) return nextResolve(specifier, context);
      const root = sdk ? agent_runtime_directory : shared_root;
      const require = sdk ? application_require : shared_require;
      const resolved = commonjs
        ? { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true }
        : nextResolve(specifier, { ...context, parentURL: base });
      // Node 会继续搜索祖先目录，只接受所选安装根中的包，防止漏装时误用开发依赖。
      const name = specifier
        .split("/")
        .slice(0, specifier.startsWith("@") ? 2 : 1)
        .join("/");
      const manifest = findPackageJSON(specifier, base);
      const expected = path.join(root, "node_modules", name, "package.json");
      if (manifest === undefined || path.relative(expected, manifest) !== "")
        throw module_not_found(new Error(`Cannot find package '${name}' in '${root}'.`), commonjs);
      return resolved;
    },
  });
}
