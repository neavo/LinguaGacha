import npm_package from "npm/package.json";
import { NPM_REGISTRIES } from "./runtime";

/** 模型可见的公共契约集中于此，私有绑定不属于包导出。 */
export function format_npm_typescript_api(): string {
  return `
interface NpmApi {
  readonly directory: string; // 共享 npm 工程的绝对路径，也是 npm 的 cwd
  missing(specs: readonly string[]): string[]; // 检查已安装版本，返回缺失或版本不满足要求的 spec
  run(args: readonly string[]): Promise<void>; // 执行 npm <args>，输出写入本工具日志，非零退出抛错
}
declare const npm: NpmApi;
`.trim();
}

/** `workspace_run` 描述引入的 `@lg/npm` 使用说明。 */
export const NPM_DESCRIPTION = [
  "### npm：`@lg/npm`",
  "",
  `- **调用与共享**：\`import { npm } from "@lg/npm"\` 调用随附 npm \`${npm_package.version}\`（不经 shell、不读 stdin，以 \`npm.directory\` 为 \`cwd\`）。\`npm.directory\` 为跨工程共享的 npm 工程，写操作自动排队；\`npm.run\` 不返回输出，包 CLI 用 \`exec --\` 调用且文件参数传绝对路径。`,
  "- **依赖管理**：先用 `npm.missing(specs)` 核对已安装版本，安装或升级后在下一次 `workspace_run` 中导入新版本；类型与文档位于 `npm.directory` 的 `node_modules/<包名>/`。",
  `- **源与安全**：未指定 \`registry\` 时自动选用官方源或镜像 \`${NPM_REGISTRIES.mirror}\`。默认禁用依赖安装脚本，确需运行时先 \`install-scripts approve <包>\` 再 \`rebuild <包>\`；\`package.json\` 损坏时直接修复后重试。`,
  "",
  "```ts",
  format_npm_typescript_api(),
  "```",
].join("\n");
