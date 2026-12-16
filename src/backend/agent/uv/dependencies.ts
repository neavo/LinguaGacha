import path from "node:path";
import { default_native_fs as fs } from "../../../native/native-fs";

/** PEP 440 解析后的版本结构，用于离线比较 `.venv` 中实际安装的版本。 */
type Pep440Version = Readonly<{
  raw: string;
  epoch: number;
  release: readonly number[];
  pre: readonly [number, number] | null;
  post: number | null;
  dev: number | null;
  local: string | null;
}>;

/** PEP 440 预发布标识排序映射。 */
const PRE_ORDER: Readonly<Record<string, number>> = {
  a: 0,
  alpha: 0,
  b: 1,
  beta: 1,
  c: 2,
  pre: 2,
  preview: 2,
  rc: 2,
};

// 完整匹配 PEP 440 规范及常见简写形式（含 epoch、pre、post、dev 与 local 段）。
const PEP440_PATTERN =
  /^(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[._-]?(alpha|beta|preview|pre|rc|a|b|c)[._-]?(\d*))?(?:[._-]?(post)[._-]?(\d*)|-(\d+))?(?:[._-]?(dev)[._-]?(\d*))?(?:\+([A-Za-z0-9._-]+))?$/iu;
const REQUIREMENT_PATTERN =
  /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(?:\(([^)]*)\)|(.*))\s*$/u; // PEP 508 包名、extras 与版本约束
const CLAUSE_PATTERN = /^(===|==|!=|>=|<=|~=|>(?!=)|<(?!=))\s*([^\s,]+)$/u; // 单条 PEP 440 比较操作符与操作数

/** PEP 503 包名归一化，使下划线、点号与大小写差异对齐到同一标识。 */
function normalize_python_package(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/gu, "-");
}

/** 解析 PEP 440 版本号；无法识别的格式返回 null，交由 uv 在安装时裁决。 */
function parse_pep440(raw: string): Pep440Version | null {
  const trimmed = raw.trim().replace(/^v/iu, "");
  const match = PEP440_PATTERN.exec(trimmed);
  if (!match) return null;
  const [
    ,
    raw_epoch,
    raw_release,
    raw_pre_tag,
    raw_pre_num,
    post_tag,
    post_num,
    dash_post,
    dev_tag,
    dev_num,
    raw_local,
  ] = match;
  const pre_tag = raw_pre_tag?.toLowerCase();
  const pre =
    pre_tag === undefined
      ? null
      : ([PRE_ORDER[pre_tag]!, raw_pre_num ? Number(raw_pre_num) : 0] as const);
  const post =
    post_tag !== undefined || dash_post !== undefined ? Number(post_num || dash_post || 0) : null;
  const dev = dev_tag !== undefined ? Number(dev_num || 0) : null;
  const local = raw_local ? raw_local.toLowerCase().replace(/[-_]+/gu, ".") : null;
  return {
    raw: raw.trim(),
    epoch: raw_epoch ? Number(raw_epoch) : 0,
    release: raw_release!.split(".").map(Number),
    pre,
    post,
    dev,
    local,
  };
}

/** 计算同一 release 下的主阶段序：纯 dev(0) < pre(1) < 正式/post(2)。 */
function version_stage(version: Pep440Version): readonly [number, number, number] {
  if (version.pre) return [1, version.pre[0], version.pre[1]];
  if (version.post === null && version.dev !== null) return [0, 0, 0];
  return [2, 0, 0];
}

/** 按 PEP 440 比较两个版本（忽略 local 段），返回 -1 / 0 / 1。 */
function compare_pep440(left: Pep440Version, right: Pep440Version): number {
  if (left.epoch !== right.epoch) return left.epoch < right.epoch ? -1 : 1;
  const length = Math.max(left.release.length, right.release.length);
  for (let i = 0; i < length; i++) {
    const a = left.release[i] ?? 0;
    const b = right.release[i] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  const left_stage = version_stage(left);
  const right_stage = version_stage(right);
  for (let i = 0; i < 3; i++) {
    if (left_stage[i]! !== right_stage[i]!) return left_stage[i]! < right_stage[i]! ? -1 : 1;
  }
  const left_post = left.post === null ? -1 : left.post;
  const right_post = right.post === null ? -1 : right.post;
  if (left_post !== right_post) return left_post < right_post ? -1 : 1;
  const left_dev = left.dev === null ? Number.POSITIVE_INFINITY : left.dev;
  const right_dev = right.dev === null ? Number.POSITIVE_INFINITY : right.dev;
  if (left_dev !== right_dev) return left_dev < right_dev ? -1 : 1;
  return 0;
}

/** 前缀匹配 `==1.2.*` 或 `~=` 的上界部分，末尾补 0 对齐。 */
function matches_prefix(actual: Pep440Version, epoch: number, prefix: readonly number[]): boolean {
  if (actual.epoch !== epoch) return false;
  return prefix.every((segment, index) => (actual.release[index] ?? 0) === segment);
}

/** 校验单条 PEP 440 版本条款。 */
function clause_satisfied(actual: Pep440Version, operator: string, operand: string): boolean {
  if (operator === "===") return actual.raw === operand;
  if ((operator === "==" || operator === "!=") && operand.endsWith(".*")) {
    const base = parse_pep440(operand.slice(0, -2));
    if (!base || base.pre || base.post !== null || base.dev !== null || base.local !== null)
      return false;
    const matched = matches_prefix(actual, base.epoch, base.release);
    return operator === "==" ? matched : !matched;
  }
  const expected = parse_pep440(operand);
  if (!expected) return false;
  if (operator === "~=") {
    if (expected.release.length < 2) return false;
    return (
      compare_pep440(actual, expected) >= 0 &&
      matches_prefix(actual, expected.epoch, expected.release.slice(0, -1))
    );
  }
  const order = compare_pep440(actual, expected);
  const same = order === 0 && (expected.local === null || actual.local === expected.local);
  if (operator === "==") return same;
  if (operator === "!=") return !same;
  if (operator === ">=") return order >= 0;
  if (operator === ">") return order > 0;
  if (operator === "<=") return order <= 0;
  if (operator === "<") return order < 0;
  return false;
}

/** 返回共享 Python 工程 `.venv` 中的解释器路径，供依赖核对与直调运行共用。 */
export function venv_python_path(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(
    directory,
    ".venv",
    ...(platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]),
  );
}

/** 核对 `.venv` 解释器与 `pyvenv.cfg` 中的基础解释器目录均有效；目录搬移失效时交由 uv 自动重建。 */
export function is_venv_ready(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!fs.exists(venv_python_path(directory, platform))) return false;
  const cfg = path.join(directory, ".venv", "pyvenv.cfg");
  try {
    const home = /^\s*home\s*=\s*(.+)$/imu.exec(fs.read_text_file(cfg))?.[1]?.trim();
    return Boolean(home && fs.exists(home));
  } catch (error) {
    // 配置缺失时解释器可能脱离虚拟环境，交由 uv 重新检查。
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** 仅在 `.venv` 解释器与 `site-packages` 均存在时读取已安装分发的 Name 与 Version。 */
function read_installed_packages(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): Map<string, string> | null {
  const python = venv_python_path(directory, platform);
  if (!fs.exists(python)) return null;
  let site_packages: string | null = null;
  if (platform === "win32") {
    const candidate = path.join(directory, ".venv", "Lib", "site-packages");
    if (fs.exists(candidate)) site_packages = candidate;
  } else {
    const lib = path.join(directory, ".venv", "lib");
    if (fs.exists(lib)) {
      for (const entry of fs.read_dirents(lib)) {
        if (!entry.isDirectory() || !entry.name.startsWith("python")) continue;
        const candidate = path.join(lib, entry.name, "site-packages");
        if (fs.exists(candidate)) {
          site_packages = candidate;
          break;
        }
      }
    }
  }
  if (!site_packages) return null;
  const installed = new Map<string, string>();
  for (const entry of fs.read_dirents(site_packages)) {
    if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
    const metadata = path.join(site_packages, entry.name, "METADATA");
    if (!fs.exists(metadata)) continue;
    try {
      const header = fs.read_text_file(metadata).split(/\r?\n\r?\n/u, 1)[0] ?? "";
      const name = /^Name:\s*(.+)$/imu.exec(header)?.[1];
      const version = /^Version:\s*(.+)$/imu.exec(header)?.[1];
      if (name && version) installed.set(normalize_python_package(name), version.trim());
    } catch {
      // 损坏的元数据条目按未安装处理，交由后续 uv add 修复。
    }
  }
  return installed;
}

/** 判断单条 PEP 508 依赖 spec 是否已由 `.venv` 中实际安装的版本满足。 */
function python_spec_satisfied(installed: ReadonlyMap<string, string>, spec: string): boolean {
  if (spec.includes(";") || spec.includes("@")) return false; // 环境标记或直链交由 uv 解析
  const match = REQUIREMENT_PATTERN.exec(spec);
  if (!match) return false;
  const name = normalize_python_package(match[1]!);
  const raw_version = installed.get(name);
  if (!raw_version) return false;
  const clauses_text = (match[2] ?? match[3] ?? "").trim();
  if (!clauses_text) return true;
  const actual = parse_pep440(raw_version);
  if (!actual) return false;
  const clauses = clauses_text.split(",").map((item) => item.trim());
  for (const item of clauses) {
    const clause = CLAUSE_PATTERN.exec(item);
    if (!clause || !clause_satisfied(actual, clause[1]!, clause[2]!)) return false;
  }
  return true;
}

/** 核对共享 Python 工程 `.venv` 中的实际安装版本，返回缺失或版本不满足要求的 spec。 */
export function find_missing_python_specs(
  directory: string,
  specs: readonly string[],
  platform: NodeJS.Platform = process.platform, // 供跨平台布局单测注入，生产调用省略
): string[] {
  if (specs.length === 0) return [];
  const installed = read_installed_packages(directory, platform);
  if (!installed) return [...specs];
  return specs.filter((spec) => !python_spec_satisfied(installed, spec));
}
