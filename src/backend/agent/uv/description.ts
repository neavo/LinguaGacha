import app_package from "../../../../package.json";
import { DEFAULT_PYTHON_VERSION, UV_INDEXES } from "./runtime";

/** 模型可见的公共契约集中于此，私有绑定不属于包导出。 */
export function format_uv_typescript_api(): string {
  return `
interface UvApi {
  readonly directory: string; // 共享 Python 工程的绝对路径，由 UV_PROJECT 固定
  missing(specs: readonly string[]): string[]; // 检查 .venv 已安装版本，返回缺失或版本不满足要求的 spec
  run(args: readonly string[]): Promise<void>; // 执行 uv <args>，输出写入本工具日志，非零退出抛错
}
declare const uv: UvApi;
`.trim();
}

/** `workspace_run` 描述引入的 `@lg/uv` 使用说明。 */
export const UV_DESCRIPTION = [
  "### Python：`@lg/uv`",
  "",
  `- **调用与共享**：\`import { uv } from "@lg/uv"\` 调用随附 uv \`${app_package.bundledTools.uv}\`（不经 shell、不读 stdin，\`cwd\` 为工作区根目录）。\`uv.directory\` 为所有工程共用的 Python 工程（初始 CPython ${DEFAULT_PYTHON_VERSION}），跨脚本写操作自动排队；\`uv.run\` 不返回输出，结构化结果写入文件再读。`,
  '- **依赖与运行**：先用 `uv.missing(specs)` 核对 `.venv`，缺失或版本不符时用 `uv.run(["add", ...missing])` 安装；运行脚本用 `uv.run(["run", "python", "work/script.py"])`（首项必须为 `"run"`）。禁止使用 `uv pip`（不入声明）和 `uv init`。',
  `- **源与修复**：未指定索引时自动选用 PyPI 或镜像 \`${UV_INDEXES.mirror}\`；工程配置损坏时直接修复 \`uv.directory\` 下的 \`pyproject.toml\`。`,
  "",
  "```ts",
  format_uv_typescript_api(),
  "```",
].join("\n");
