import { deploy_packaged_tools, resolve_builder_arch } from "./native-tools.mjs";

/** 按目标平台部署随包原生工具与解析器绑定。 */
export default async function after_pack(context) {
  await deploy_packaged_tools({
    root: context.packager.projectDir,
    appDirectory: context.appOutDir,
    resourcesDirectory: context.packager.getResourcesDir(context.appOutDir),
    platform: context.electronPlatformName,
    arch: resolve_builder_arch(context.arch),
  });
}
