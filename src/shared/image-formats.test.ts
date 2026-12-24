import { expect, it } from "vitest";
import {
  resolve_raster_image_extension,
  resolve_raster_image_mime,
  resolve_workspace_image_mime,
} from "./image-formats";

it("工作区可预览矢量图，光栅请求只按文件名识别支持的后缀", () => {
  expect(resolve_workspace_image_mime("book/cover.SVG")).toBe("image/svg+xml");
  expect(resolve_raster_image_mime("book/cover.SVG")).toBeNull();
  expect(resolve_raster_image_mime("book.svg/cover.JpEg")).toBe("image/jpeg");
  expect(resolve_raster_image_mime("book.png/.gif")).toBeNull();
  expect(resolve_raster_image_extension("book/cover.JpG")).toBe("jpg");
  expect(resolve_raster_image_extension("book/cover.JpEg")).toBe("jpeg");
  expect(resolve_raster_image_extension("book/cover.svg")).toBeNull();
});
