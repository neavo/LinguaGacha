import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, copyFileSync, renameSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { remove, rename } from "@lg/utils/fs";
import {
  AGENT_IMAGE_MAX_EDGE,
  IMAGE_STATE_MEMBER,
  read_image_package_manifest,
  resolve_raster_image_extension,
  read_image_book,
  select_image_regions,
} from "@lg/image";
import { pixels, run_with_webgpu_fallback, validate_device } from "./inference.mjs";

/** 识图和 QA 按行读取 JSON 对象，不接受数组或空值。 */
export const is_record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** 校验末尾选项对象并提取推理设备，拦截误传旧式位置字符串（如 `'cpu'`）。 */
function read_device_option(options) {
  if (!is_record(options)) throw new Error("Expected options object");
  const { device = "auto" } = options;
  validate_device(device);
  return device;
}

/** 路径、批次名和正文都须包含非空白字符。 */
export const is_non_empty_string = (value) => typeof value === "string" && value.trim() !== "";

/** 回填与 QA 都按资产路径和包内行号关联工程快照，行号只在所属资产内唯一。 */
export function index_project_items(items, assets) {
  if (!Array.isArray(items))
    throw new Error("Expected project items array from ws.readDataset('items')");
  const index = new Map();
  for (const item of items) {
    if (assets.has(item?.file_path) && Number.isInteger(item.row_number)) {
      index.set(`${item.file_path}\0${item.row_number}`, item);
    }
  }
  return index;
}

/** 在同一目录写完再替换，写入中断时保留原图片包清单或识图会话。 */
export function replace_json(file, value) {
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value));
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 在目标同卷独占暂存目录，整册生成后才竞争目标名。成功改名后暂存路径已不再归本次操作。 */
export async function publish_directory(target, build) {
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(path.join(parent, ".image-"));
  try {
    const result = await build(stage);
    await rename(stage, target, { overwrite: false });
    return result;
  } catch (cause) {
    try {
      await remove(stage, { recursive: true, force: true });
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], "Image operation and cleanup failed.", { cause });
    }
    throw cause;
  }
}

/** 扫描和编辑会原地写入掩码。设备回退时重新生成目录，文件占用重试则复用已有结果。 */
function build_image_directory(output, build) {
  const target = path.resolve(output);
  return run_with_webgpu_fallback(async () => {
    if (existsSync(target)) throw new Error(`Image work directory already exists: ${target}`);
    const result = await publish_directory(target, build);
    return { directory: target, ...result };
  });
}

/** 整册共享识别会话。选字前只生成原稿与候选区域；`options` 支持 `{ device }`。 */
export async function scan(sources, directory, options = {}) {
  const device = read_device_option(options);
  if (sources.length === 0) throw new Error("At least one source image is required");
  return build_image_directory(directory, async (stage) => {
    await mkdir(path.join(stage, "originals"), { recursive: true });
    const pageSpecs = [];
    for (const source of sources) {
      const relativePath = source.relativePath.replaceAll("\\", "/");
      const extension = resolve_raster_image_extension(relativePath);
      if (!extension) throw new Error(`Unsupported image source format: ${relativePath}`);
      const bytes = readFileSync(source.path);
      const pageId = randomUUID();
      const original = `originals/${pageId}.${extension}`;
      await writeFile(path.join(stage, original), bytes);
      pageSpecs.push({
        pageId,
        relativePath,
        original,
        sha256: createHash("sha256").update(bytes).digest("hex"), // 同一份原字节用于入包及译文继承。
      });
    }
    const scanned = await pixels("scan", { pages: pageSpecs, output: stage }, device);
    if (scanned.pages.length !== pageSpecs.length) throw new Error("Invalid image scan result");
    return {
      pages: scanned.pages,
      annotatedPages: scanned.annotatedPages,
      sheetCount: scanned.sheetCount,
      ...(scanned.runtime ? { runtime: scanned.runtime } : {}),
    };
  });
}

/** 输出带 0~1000 归一化刻度网格与区域掩码轮廓的整页定位参考图（不依赖 scanDir）。 */
export async function inspect_page(directory, target, output) {
  const preview = path.resolve(output);
  if (path.extname(preview).toLowerCase() !== ".png" || existsSync(preview))
    throw new Error("Page preview requires a new PNG path");
  const resolved = path.resolve(directory);
  // 兼容直接传入只读展开目录（如 `sources/<asset>`）或准备目录（其下含 `package/`）。
  const root = existsSync(path.join(resolved, IMAGE_STATE_MEMBER))
    ? resolved
    : path.join(resolved, "package");
  return pixels("inspect_page", {
    ...target,
    root,
    maxEdge: AGENT_IMAGE_MAX_EDGE,
    output: preview,
  });
}

/** 在既有准备目录上批量执行多边形掩码编辑、按需补消字与漏检区域新建，原子发布新准备目录；`options` 支持 `{ device }`。 */
export async function edit_regions(directory, edits, output, options = {}) {
  const device = read_device_option(options);
  if (!Array.isArray(edits) || edits.length === 0)
    throw new Error("Expected a non-empty list of region edits");
  const previousRoot = path.resolve(directory);
  const previousPackage = path.join(previousRoot, "package");
  read_image_package_manifest(previousPackage); // 提前拦截非法源目录。

  return build_image_directory(output, async (stage) => {
    const packageDirectory = path.join(stage, "package");
    await cp(previousPackage, packageDirectory, { recursive: true });
    const edited = await pixels("edit_regions", { root: packageDirectory, edits }, device);
    const { book } = read_image_package_manifest(packageDirectory); // 合并编辑后校验整包契约与页序。
    return {
      pages: book.pages.length,
      items: select_image_regions(book).size,
      created: edited.created,
      updated: edited.updated,
      ...(edited.runtime ? { runtime: edited.runtime } : {}),
    };
  });
}

/** 从扫描结果准备全册消字与排版材料并原子发布；`options` 支持 `{ device, readingDirection, spreadPageIds }`。 */
export async function prepare_book(directory, selected, output, options = {}) {
  const device = read_device_option(options);
  const { readingDirection, spreadPageIds } = options;
  const root = path.resolve(directory);

  return build_image_directory(output, async (stage) => {
    const packageDirectory = path.join(stage, "package");
    await mkdir(packageDirectory, { recursive: true });
    const prepared = await pixels(
      "prepare",
      {
        root,
        output: packageDirectory,
        selected,
        ...(readingDirection !== undefined ? { readingDirection } : {}),
        ...(spreadPageIds !== undefined ? { spreadPageIds } : {}),
      },
      device,
    );
    const book = { bookId: randomUUID(), pages: prepared.pages };
    const { records } = prepared;
    read_image_book(book, records);
    await mkdir(path.join(packageDirectory, "originals"), { recursive: true });
    for (const { original } of book.pages) {
      copyFileSync(path.join(root, original), path.join(packageDirectory, original));
    }
    await writeFile(path.join(packageDirectory, IMAGE_STATE_MEMBER), JSON.stringify(book));
    await writeFile(path.join(packageDirectory, "items.json"), JSON.stringify(records));
    return {
      pages: book.pages.length,
      items: select_image_regions(book).size,
      ...(prepared.runtime ? { runtime: prepared.runtime } : {}),
    };
  });
}

const FONT_SIZE_BOX_ALLOWANCE = 1.1; // 放宽 10% 余量，仅拦截物理上连单字都无法容纳的明显过大字号。
export const REGION_STYLE_KEYS = new Set([
  "font",
  "fontWeight",
  "fontSize",
  "textColor",
  "strokeColor",
  "strokeWidth",
  "angle",
]); // `setStyles` 与 QA 校验共用的区域样式字段白名单。

/** 批量修改区域样式并按单源包契约整包校验后原子保存；字段省略保持原值，`null`（或 `angle: 0`）清除恢复自动。 */
export function set_image_styles(directory, styles) {
  if (!Array.isArray(styles)) throw new Error("Invalid image styles");
  const resolved = path.resolve(directory);
  const root = path.join(resolved, "package");
  const { book, records } = read_image_package_manifest(root);
  const targets = new Map(
    book.pages.flatMap((page) =>
      page.regions.map((region) => [page.pageId + "/" + region.regionId, { page, region }]),
    ),
  ); // `pageId/regionId` 索引，单批内命中后即删除以拒绝重复目标。
  for (const item of styles) {
    if (!is_record(item)) throw new Error("Invalid image styles");
    const key = item.pageId + "/" + item.regionId;
    const target = targets.get(key);
    if (!targets.delete(key)) throw new Error("Unknown or duplicate image style target");
    const { page, region } = target;
    let changed = false; // 要求每条更新至少显式改动一个样式字段。
    for (const [field, value] of Object.entries(item)) {
      if (field === "pageId" || field === "regionId") continue;
      if (!REGION_STYLE_KEYS.has(field)) throw new Error(`Unknown image style field: ${field}`);
      if (value === undefined) continue;
      changed = true;
      if (field === "textColor") {
        region.textColor = value;
      } else if (field === "angle") {
        if (value === null || value === 0) delete region.angle;
        else region.angle = value;
      } else if (field === "fontSize") {
        if (value === null) {
          delete region.fontSize;
        } else {
          const [, , width, height] = region.box;
          const limit = Math.min(width, height) * FONT_SIZE_BOX_ALLOWANCE; // 区域短边放宽余量后的物理上限。
          if (typeof value === "number" && value > limit) {
            throw new Error(
              `Font size ${value} exceeds region ${region.regionId} box (${width}x${height}) on page ${page.pageId}`,
            );
          }
          region.fontSize = value;
        }
      } else if (field === "font") {
        if (value === null) delete region.font;
        else region.font = typeof value === "string" ? value.trim() : value;
      } else if (value === null) {
        delete region[field];
      } else {
        region[field] = value;
      }
    }
    if (!changed) throw new Error(`Empty image style update for ${key}`);
  }
  read_image_book(book, records); // 复用包契约校验修改后的字段类型与取值范围。
  replace_json(path.join(root, IMAGE_STATE_MEMBER), book);
  return { directory: resolved, updated: styles.length };
}
