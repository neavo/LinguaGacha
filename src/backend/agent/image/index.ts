import path from "node:path";
import type { ImageTextFontInfo } from "../../../shared/image-text";
import type { WorkspaceRenderImageTextResult } from "../tools/render-image-text";
import { workspace_requests } from "../workspace/runtime/request-channel";
export {
  resolve_raster_image_extension,
  resolve_raster_image_mime,
} from "../../../shared/image-formats";
export { IMAGE_TEXT_RULES } from "../../../shared/image-text";
export {
  image_layout_area_path,
  read_image_book,
  read_image_text_style,
  read_image_writeback,
  select_image_regions,
} from "../../../shared/image-package";
export { IMAGE_STATE_MEMBER, read_image_package_manifest } from "../../file/image/image-package";
export { AGENT_IMAGE_MAX_EDGE } from "../../../shared/agent-image";
export { ProjectAssetPathIndex } from "../../../shared/project/project-asset-paths";

/** 宿主批量绘字并把图集 PNG 写入工作区临时文件，调用方合成后负责释放 sheets。 */
export async function render_image_text(
  files: readonly string[],
): Promise<WorkspaceRenderImageTextResult> {
  return workspace_requests().call({
    kind: "render_image_text",
    paths: files.map((file) => path.resolve(file)),
  });
}

/** 查询宿主本机已安装字体族列表（含样式与中英文完整名），供核对精确字体族名。 */
export async function list_image_text_fonts(): Promise<ImageTextFontInfo[]> {
  return workspace_requests().call({ kind: "list_image_text_fonts" });
}
