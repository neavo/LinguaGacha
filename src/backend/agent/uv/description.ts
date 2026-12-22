import app_package from "../../../../package.json";
import { DEFAULT_PYTHON_VERSION, UV_INDEXES } from "./runtime";

/** 模型可见的公共契约集中于此，私有绑定不属于包导出。 */
export function format_uv_typescript_api(): string {
  return `
interface UvApi {
  readonly directory: string; // 共享 Python 工程绝对路径
  missing(specs: readonly string[]): string[]; // 核对 .venv 已安装版本，返回缺失或版本不符的 spec
  python(input: string | readonly string[], options?: { capture?: false }): Promise<void>; // 字符串按 -c 执行，数组为 argv，输出实时写入工具日志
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
  `使用 \`import { uv } from "@lg/uv"\` 调用 uv \`${app_package.bundledTools.uv}\`，共享工程初始使用 CPython ${DEFAULT_PYTHON_VERSION}。`,
  "",
  "- 命令在工作区根目录执行，不经 shell，不读取 stdin，已设置 `PYTHONUTF8=1` 和 `PYTHONUNBUFFERED=1`。",
  '- 优先用 `uv.python` 调用 `.venv` 解释器，需要临时依赖（`--with`）或调用包 CLI 时，用 `uv.run(["run", ...])`。',
  '- 用 `uv.missing(specs)` 检查依赖，再用 `uv.run(["add", ...missing])` 安装缺失的包，禁止使用 `uv pip` 和 `uv init`。',
  `- 安装时未指定索引则使用 PyPI 或镜像 \`${UV_INDEXES.mirror}\`，若工程配置损坏，修复 \`uv.directory\` 下的 \`pyproject.toml\`。`,
  "",
  "```ts",
  format_uv_typescript_api(),
  "```",
].join("\n");
