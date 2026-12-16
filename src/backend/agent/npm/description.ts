import npm_package from "npm/package.json";
import { NPM_REGISTRIES } from "./runtime";

/** 模型可见的公共契约集中于此，私有绑定不属于包导出。 */
export function format_npm_typescript_api(): string {
  return `
interface NpmApi {
  readonly directory: string; // 共享 npm 工程绝对路径（即 npm 的 cwd）
  missing(specs: readonly string[]): string[]; // 核对已安装版本，返回缺失或版本不符的 spec
  run(args: readonly string[]): Promise<void>; // 执行 npm <args>（输出入工具日志，不返回输出，非零退出抛错）
}
declare module '@lg/npm' {
  export const npm: NpmApi;
}
`.trim();
}

/** `workspace_run` 描述引入的 `@lg/npm` 使用说明。 */
export const NPM_DESCRIPTION = [
  "### npm：`@lg/npm`",
  "",
  `- **共享环境**：通过 \`import { npm } from "@lg/npm"\` 调用随附 npm \`${npm_package.version}\`（不经 shell、不读 stdin，写操作自动排队）。`,
  "- **依赖与 CLI**：先用 `npm.missing(specs)` 查缺；安装或升级后在下一次 `workspace_run` 中导入新版本。包文档与类型位于 `npm.directory` 的 `node_modules/<包名>/`；调用包 CLI 时用 `exec --` 且文件参数传绝对路径。",
  `- **源与安全**：未指定 \`registry\` 时自动选用官方源或镜像 \`${NPM_REGISTRIES.mirror}\`。默认禁用安装脚本，确需运行时先 \`install-scripts approve <包>\` 再 \`rebuild <包>\`；\`package.json\` 损坏时直接修复后重试。`,
  "",
  "```ts",
  format_npm_typescript_api(),
  "```",
].join("\n");
