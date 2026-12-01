import path from "node:path";
import { deploy_packaged_tools, resolve_builder_arch } from "./native-tools.mjs";

/** 按目标平台部署随包工具。 */
export default async function after_pack(context) {
  await deploy_packaged_tools({
    root: context.packager.projectDir,
    appDirectory: context.appOutDir,
    binDirectory: path.join(context.packager.getResourcesDir(context.appOutDir), "bin"),
    platform: context.electronPlatformName,
    arch: resolve_builder_arch(context.arch),
  });
}
