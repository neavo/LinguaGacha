import type { TSchema } from "typebox";
import { MEDIA_ITEMS_SCHEMA, MEDIA_PACKAGE_MANIFEST_SCHEMA } from "../../../shared/media-package";
import { create_schema_renderer } from "../workspace/schema-description";

export {
  MEDIA_ITEMS_SCHEMA,
  MEDIA_PACKAGE_MANIFEST_SCHEMA,
  read_media_items,
  read_media_package_manifest,
  read_media_writeback_items,
  read_media_work_manifest,
} from "../../../shared/media-package";

/** 按需呈现当前 `.media` JSON 形状，领域语义仍由 media skill 说明。 */
export function describe_package(): string {
  return create_schema_renderer(
    new Map<TSchema, string>([
      [MEDIA_PACKAGE_MANIFEST_SCHEMA, "MediaPackageManifest"],
      [MEDIA_ITEMS_SCHEMA, "MediaItems"],
    ]),
  ).declarations();
}
