import app_package from "../../../../package.json";
import { DEFAULT_PYTHON_VERSION, UV_INDEXES } from "./runtime";

/** 模型可见的公共契约集中于此，私有绑定不属于包导出。 */
export function format_uv_typescript_api(): string {
  return `
interface UvApi {
  readonly directory: string; // 共享 Python 工程的绝对路径，由 UV_PROJECT 固定
  missing(specs: readonly string[]): string[]; // 检查 .venv 已安装版本，返回缺失或版本不满足要求的 spec
  python(input: string | readonly string[], options?: { capture?: false }): Promise<void>; // 直调 .venv Python（传字符串按 -c 执行，传数组为 argv），免锁并发
  python(input: string | readonly string[], options: { capture: true }): Promise<{ stdout: string; stderr: string }>; // 捕获 UTF-8 标准输出与错误
  run(args: readonly string[]): Promise<void>; // 执行 uv <args>，输出写入本工具日志，非零退出抛错
}
declare const uv: UvApi;
`.trim();
}

/** `workspace_run` 描述引入的 `@lg/uv` 使用说明。 */
export const UV_DESCRIPTION = [
  "### Python：`@lg/uv`",
  "",
  `- **共享环境**：\`import { uv } from "@lg/uv"\` 调用随附 uv \`${app_package.bundledTools.uv}\` 与共享工程 \`uv.directory\`（初始 CPython ${DEFAULT_PYTHON_VERSION}，不经 shell、不读 stdin，\`cwd\` 为工作区根目录）。宿主已默认设置 \`PYTHONUTF8=1\` 与 \`PYTHONUNBUFFERED=1\`，无需手动传 \`-X utf8\` 或重定向 stdout。`,
  '- **运行 Python**：常规执行优先使用 `uv.python` 直调 `.venv` 解释器，免写锁且支持多工程并发——传字符串直接执行内联代码（`uv.python("print(1)")`），传数组运行脚本文件（`uv.python(["work/script.py", "--arg"])`）；需要把输出直接拿回 JS 变量时传 `{ capture: true }`，否则输出实时写入工具日志。',
  '- **管理依赖与包命令**：先用 `uv.missing(specs)` 核对 `.venv`，缺失或版本不符时用 `uv.run(["add", ...missing])` 安装；需要临时依赖（`--with`）或调用包 CLI 时用 `uv.run(["run", ...])`（无环境变更选项且 `.venv` 已就绪时自动免同步、免写锁）。禁止使用 `uv pip`（不入声明）和 `uv init`。',
  `- **源与修复**：写操作未指定索引时自动选用 PyPI 或镜像 \`${UV_INDEXES.mirror}\`；工程配置损坏时直接修复 \`uv.directory\` 下的 \`pyproject.toml\`。`,
  "",
  "```ts",
  format_uv_typescript_api(),
  "```",
].join("\n");
