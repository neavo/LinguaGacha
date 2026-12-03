import path from "node:path";
import { default_native_fs as fs } from "../../../native/native-fs";
import type { ImageTextPaint } from "../../../shared/image-text";
import { workspace_requests } from "../workspace/runtime/request-channel";
export { resolve_raster_image_extension } from "../../../shared/image-formats";
export { IMAGE_TEXT_RULES } from "../../../shared/image-text";
export {
  image_layout_area_path,
  read_image_book,
  read_image_font_sizes,
  read_image_writeback,
  select_image_regions,
} from "../../../shared/image-package";
export { IMAGE_STATE_MEMBER, read_image_package_manifest } from "../../file/image/image-package";
export { AGENT_IMAGE_MAX_EDGE } from "../../../shared/agent-image";
export { ProjectAssetPathIndex } from "../../../shared/project/project-asset-paths";

/** 与 PDF 打印一样，宿主用临时文件交接结果，SDK 读取后释放。 */
export async function render_image_text_page(file: string): Promise<ImageTextPaint[]> {
  const result = await workspace_requests().call({
    kind: "render_image_text_page",
    path: path.resolve(file),
  });
  try {
    return JSON.parse(fs.read_text_file(result.path));
  } finally {
    fs.unlink(result.path, { force: true });
  }
}
