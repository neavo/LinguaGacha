import path from "node:path";

/** 当前版本拥有的只读发行资源；可写工作区与用户数据不属于此对象。 */
export type AppResources = Readonly<{
  builtinRoot: string; // Backend 与 Agent 共用的内置产品资源。
  fontsDirectory: string; // 界面、PDF 与图片文字宿主共用字体。
  binDirectory: string; // 随包原生工具与命令包装器。
  backendParsersDirectory: string; // Backend/CLI 动态解析器。
  agentNodeSeedDirectory: string; // 用户 Node 环境的首次初始化模板。
  agentNpmCliDirectory: string; // Agent 使用的固定版本 npm。
  agentRuntimeDirectory: string; // Agent 入口、Worker 与公开 SDK。
}>;

/** GUI 与 CLI 共用真实资源位置，后端只消费入口注入的路径。 */
export function resolve_app_resources(args: {
  packaged: boolean;
  resourcesPath: string;
  projectRoot: string;
}): AppResources {
  const resources = args.packaged
    ? args.resourcesPath
    : path.join(args.projectRoot, "build/dev/resources");
  return {
    builtinRoot: path.join(args.packaged ? args.resourcesPath : args.projectRoot, "builtin"),
    fontsDirectory: path.join(
      args.packaged ? args.resourcesPath : path.join(args.projectRoot, "public"),
      "fonts",
    ),
    binDirectory: path.join(resources, "bin"),
    backendParsersDirectory: path.join(resources, "backend-parsers"),
    agentNodeSeedDirectory: path.join(resources, "agent-node-seed"),
    agentNpmCliDirectory: path.join(resources, "agent-npm-cli"),
    agentRuntimeDirectory: path.join(resources, "agent-runtime"),
  };
}
