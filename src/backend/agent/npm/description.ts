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
  `使用 \`import { npm } from "@lg/npm"\` 调用 npm \`${npm_package.version}\`。命令不经 shell，不读取 stdin。`,
  "",
  "- 先用 `npm.missing(specs)` 检查依赖。安装或升级后，在下一次 `workspace_run` 中导入新版本。",
  "- 在 `npm.directory` 下的 `node_modules/<包名>/` 查阅包文档和类型。调用包 CLI 时用 `exec --`，文件参数传绝对路径。",
  `- 未指定 \`registry\` 时使用官方源或镜像 \`${NPM_REGISTRIES.mirror}\`。若 \`package.json\` 损坏，先修复再重试。`,
  "- 默认禁用安装脚本。确需运行时，先执行 `install-scripts approve <包>`，再执行 `rebuild <包>`。",
  "",
  "```ts",
  format_npm_typescript_api(),
  "```",
].join("\n");
