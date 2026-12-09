import { createRequire } from "node:module";
import path from "node:path";
import { default_native_fs as fs } from "../../../native/native-fs";

/** 随附 npm 的包 spec 解析器，未提供类型声明，只描述这里读取的字段。 */
type NpmPackageArg = (spec: string) => {
  name: string | null;
  type: string;
  rawSpec: string;
  fetchSpec: string | null;
};

/** 随附 npm 的 semver 模块子集。 */
type SemverModule = {
  valid(version: string): string | null;
  satisfies(version: string, range: string): boolean;
};

/** 仅读取共享工程自身 node_modules 中的包清单，避免解析到应用或开发目录的依赖。 */
function read_installed_version(nodeRoot: string, name: string): string | null {
  const manifest = path.join(nodeRoot, "node_modules", ...name.split("/"), "package.json");
  if (!fs.exists(manifest)) return null;
  try {
    const parsed = JSON.parse(fs.read_text_file(manifest)) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    // 损坏的包清单按缺失处理，交由后续 npm install 覆盖修复。
    return null;
  }
}

/** 复用随附 npm 的 spec 解析器与 semver 比较器，无法离线判断的 spec 保守按缺失处理。 */
function spec_satisfied(
  nodeRoot: string,
  spec: string,
  npa: NpmPackageArg,
  semver: SemverModule,
): boolean {
  let parsed: ReturnType<NpmPackageArg>;
  try {
    parsed = npa(spec);
  } catch {
    return false;
  }
  if (!parsed.name) return false;
  const installed = read_installed_version(nodeRoot, parsed.name);
  if (!installed) return false;
  if (parsed.type === "tag") return parsed.rawSpec === ""; // 仅无版本包名视为任意已装版本均满足
  if (parsed.type === "version") {
    if (!parsed.fetchSpec) return false;
    const actual = semver.valid(installed);
    const expected = semver.valid(parsed.fetchSpec);
    return actual !== null && expected !== null
      ? actual === expected
      : installed === parsed.fetchSpec;
  }
  if (parsed.type === "range") {
    return parsed.fetchSpec !== null && semver.satisfies(installed, parsed.fetchSpec);
  }
  return false;
}

/** 核对共享 npm 工程 node_modules 中的实际安装版本，返回缺失或版本不满足要求的 spec。 */
export function find_missing_npm_specs(
  nodeRoot: string,
  agentNpmCliDirectory: string,
  specs: readonly string[],
): string[] {
  if (specs.length === 0) return [];
  const load = createRequire(path.join(agentNpmCliDirectory, "package.json"));
  const npa = load("npm-package-arg") as NpmPackageArg;
  const semver = load("semver") as SemverModule;
  return specs.filter((spec) => !spec_satisfied(nodeRoot, spec, npa, semver));
}
