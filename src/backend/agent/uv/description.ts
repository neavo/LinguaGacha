import app_package from "../../../../package.json";
import { DEFAULT_PYTHON_VERSION, UV_INDEXES } from "./runtime";

/** 模型可见的公共契约集中于此，私有绑定不属于包导出。 */
export function format_uv_typescript_api(): string {
  return `
interface UvApi {
  readonly directory: string; // 共享 Python 工程绝对路径（由 UV_PROJECT 固定）
  missing(specs: readonly string[]): string[]; // 核对 .venv 已安装版本，返回缺失或版本不符的 spec
  python(input: string | readonly string[], options?: { capture?: false }): Promise<void>; // 直调 .venv Python（字符串按 -c 执行，数组为 argv），免写锁并发，输出实时入工具日志
  python(input: string | readonly string[], options: { capture: true }): Promise<{ stdout: string; stderr: string }>; // 同上，捕获 UTF-8 标准输出与错误
  run(args: readonly string[]): Promise<void>; // 执行 uv <args>（输出入工具日志，非零退出抛错）
}
declare module '@lg/uv' {
  export const uv: UvApi;
}
`.trim();
}

/** `workspace_run` 描述引入的 `@lg/uv` 使用说明。 */
export const UV_DESCRIPTION = [
  "### Python：`@lg/uv`",
  "",
  `- **共享环境**：通过 \`import { uv } from "@lg/uv"\` 调用随附 uv \`${app_package.bundledTools.uv}\` 与共享工程（初始 CPython ${DEFAULT_PYTHON_VERSION}，不经 shell、不读 stdin，\`cwd\` 为工作区根目录，已预设 \`PYTHONUTF8=1\` 与 \`PYTHONUNBUFFERED=1\`）。`,
  '- **常规执行**：优先使用 `uv.python` 直调 `.venv` 解释器（免写锁并发）；需要临时依赖（`--with`）或调用包 CLI 时用 `uv.run(["run", ...])`（无环境变更且 `.venv` 已就绪时自动免同步、免写锁）。',
  '- **依赖与限制**：先用 `uv.missing(specs)` 查缺，再用 `uv.run(["add", ...missing])` 安装；禁止使用 `uv pip`（不入声明）与 `uv init`。',
  `- **源与修复**：写操作未指定索引时自动选用 PyPI 或镜像 \`${UV_INDEXES.mirror}\`；工程配置损坏时直接修复 \`uv.directory\` 下的 \`pyproject.toml\`。`,
  "",
  "```ts",
  format_uv_typescript_api(),
  "```",
].join("\n");
