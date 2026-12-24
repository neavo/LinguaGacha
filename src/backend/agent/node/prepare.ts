import path from "node:path";

import { default_native_fs as fs } from "../../../native/native-fs";

const INITIAL_MANIFEST = {
  name: "lg-agent-node",
  private: true,
  type: "module",
};

/** 在系统租约内初始化用户工程，后续准备保留用户事实。 */
export async function prepare_node_environment(root: string): Promise<void> {
  // 租约内只在准备开始时回收残留，失败保留暂存材料及原始错误。
  const staging = `${path.resolve(root)}.prepare`;
  await fs.remove_async(staging, { recursive: true, force: true, retry: true });
  if (!(await fs.entry_exists_async(root))) {
    await fs.make_dir_async(path.dirname(staging));
    await fs.make_dir_exclusive(staging);
    await fs.write_file(
      path.join(staging, "package.json"),
      JSON.stringify(INITIAL_MANIFEST, null, 2),
    );
    await fs.rename_async(staging, root, { overwrite: false });
  }
  // 当前目录缺清单时仍锚定 npm 本地工程，保留 npm init 等恢复入口。
  await fs.make_dir_async(path.join(root, "node_modules"));
  // 只补齐缺失的配置。已有配置归用户所有，排他创建遇到 `EEXIST` 即可保留原文件。
  for (const [name, content] of [
    ["npmrc", "cache=${LG_NODE_ROOT}/cache\nprefix=${LG_NODE_ROOT}/global\n"],
    ["global.npmrc", ""],
  ] as const) {
    try {
      await fs.write_file(path.join(root, name), content, { flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
}

if (import.meta.main) {
  const [root, ...extra] = process.argv.slice(2);
  if (!root || extra.length > 0) throw new Error("Invalid Node preparation arguments.");
  await prepare_node_environment(root);
}
