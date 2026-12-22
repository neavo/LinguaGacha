import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url)); // buildtools/vite 上两级即为仓库根目录

/** 按仓库根定位构建输入与资源路径。 */
export function project_path(...segments: string[]): string {
  return path.resolve(PROJECT_ROOT, ...segments);
}
