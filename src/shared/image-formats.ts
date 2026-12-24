const RASTER_IMAGE_FORMATS = [
  { mime: "image/png", extensions: ["png"] },
  { mime: "image/jpeg", extensions: ["jpg", "jpeg"] },
  { mime: "image/webp", extensions: ["webp"] },
  { mime: "image/bmp", extensions: ["bmp"] },
  { mime: "image/avif", extensions: ["avif"] },
  { mime: "image/gif", extensions: ["gif"] },
] as const; // 上传、回执与图片包共用光栅格式表。

const WORKSPACE_IMAGE_FORMATS = [
  ...RASTER_IMAGE_FORMATS,
  { mime: "image/svg+xml", extensions: ["svg"] },
] as const; // SVG 只进入工作区预览与资源引用保护。

export type SupportedRasterImageMime = (typeof RASTER_IMAGE_FORMATS)[number]["mime"]; // 受支持的静态光栅图片 MIME 联合类型。
type SupportedWorkspaceImageMime = (typeof WORKSPACE_IMAGE_FORMATS)[number]["mime"]; // 工作区预览支持的图片 MIME（含 SVG）。

export const SUPPORTED_RASTER_IMAGE_EXTENSIONS: readonly string[] = Object.freeze(
  RASTER_IMAGE_FORMATS.flatMap(({ extensions }) => [...extensions]),
); // 受支持的静态光栅图片扩展名列表。
export const SUPPORTED_RASTER_IMAGE_MIMES: ReadonlySet<string> = new Set(
  RASTER_IMAGE_FORMATS.map(({ mime }) => mime),
); // 受支持的静态光栅图片 MIME 集合。
export const SUPPORTED_WORKSPACE_IMAGE_EXTENSIONS: readonly string[] = Object.freeze(
  WORKSPACE_IMAGE_FORMATS.flatMap(({ extensions }) => [...extensions]),
); // 工作区预览支持的图片扩展名列表（含 SVG）。

/** 只取文件名末尾的扩展名，排除目录中的点和无主名的隐藏文件。 */
function image_extension(filename: string): string {
  return /[^/\\]\.(\w+)$/u.exec(filename)?.[1]?.toLowerCase() ?? "";
}

/** 返回包内可保存的规范后缀，保留 jpg 与 jpeg 的区分。 */
export function resolve_raster_image_extension(filename: string): string | null {
  const extension = image_extension(filename);
  return SUPPORTED_RASTER_IMAGE_EXTENSIONS.includes(extension) ? extension : null;
}

/** 由调用方选择格式表，避免预览支持的 SVG 混入光栅请求。 */
function resolve_image_mime<M extends string>(
  filename: string,
  formats: readonly { readonly mime: M; readonly extensions: readonly string[] }[],
): M | null {
  const extension = image_extension(filename);
  for (const format of formats) {
    if (format.extensions.includes(extension)) return format.mime;
  }
  return null;
}

/** 按文件名解析受支持的静态光栅图片 MIME（不含 SVG）。 */
export function resolve_raster_image_mime(filename: string): SupportedRasterImageMime | null {
  return resolve_image_mime(filename, RASTER_IMAGE_FORMATS);
}

/** 工作区按文件名预览，上传和模型看图另按内容识别。 */
export function resolve_workspace_image_mime(filename: string): SupportedWorkspaceImageMime | null {
  return resolve_image_mime(filename, WORKSPACE_IMAGE_FORMATS);
}
