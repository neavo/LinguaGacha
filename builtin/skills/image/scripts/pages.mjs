import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, copyFileSync, renameSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { remove, rename } from "@lg/utils/fs";
import {
  AGENT_IMAGE_MAX_EDGE,
  IMAGE_STATE_MEMBER,
  read_image_package_manifest,
  read_image_font_sizes,
  resolve_raster_image_extension,
  image_layout_area_path,
  read_image_book,
  select_image_regions,
} from "@lg/image";
import { pixels, run_with_webgpu_fallback } from "./inference.mjs";

// 扫描子格和重分格共用 `rNNNN` 组号。重分格摘要可能全是数字，不能把 `-qa` 算入组号。
const BUBBLE_PART_PATTERN = /^(r\d+)-(?:\d+|qa-[a-f0-9]{12})$/u;

/** 识图和 QA 按同一规则收集连体气泡子格，跳过独立区域和整泡。 */
export function group_bubble_parts(regions) {
  const groups = Map.groupBy(regions, ({ kind, regionId }) =>
    kind === "bubble" ? BUBBLE_PART_PATTERN.exec(regionId)?.[1] : undefined,
  );
  groups.delete(undefined);
  return groups;
}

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

/** 整册共享识别会话。选字前只生成原稿与候选区域。 */
export async function scan(sources, directory, device = "auto") {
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

/** 查看目标气泡组的 OCR 编号，预览保持整页。 */
export async function inspectGroup(directory, target, output) {
  const preview = path.resolve(output);
  if (path.extname(preview).toLowerCase() !== ".png" || existsSync(preview))
    throw new Error("Bubble preview requires a new PNG path");
  return pixels("inspect_bubble_group", {
    ...target,
    root: path.resolve(directory),
    output: preview,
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

/** 在既有准备目录上批量执行多边形掩码编辑、按需补消字与漏检区域新建，原子发布新准备目录。 */
export async function edit_regions(directory, edits, output, options = {}) {
  if (!Array.isArray(edits) || edits.length === 0)
    throw new Error("Expected a non-empty list of region edits");
  const { device = "auto" } = options;
  const previousRoot = path.resolve(directory);
  const previousPackage = path.join(previousRoot, "package");
  read_image_package_manifest(previousPackage); // 提前拦截非法源目录。

  return build_image_directory(output, async (stage) => {
    const packageDirectory = path.join(stage, "package");
    await cp(previousPackage, packageDirectory, { recursive: true });
    const partitionFile = path.join(previousRoot, "partitions.json");
    if (existsSync(partitionFile)) copyFileSync(partitionFile, path.join(stage, "partitions.json"));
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

/** 纠正一个气泡组，生成可原子替换的完整资产。 */
export async function repartition(directory, correction, previous, output, options = {}) {
  return prepare_book(directory, [], output, options, { correction, previous });
}

/** 首次从扫描结果准备全册，或在重分格时合并目标组改动后整册原子发布。 */
export async function prepare_book(directory, selected, output, options = {}, repair) {
  const { device = "auto", readingDirection, spreadPageIds } = options;
  const correction = repair?.correction;
  const update = repair?.previous;
  const root = path.resolve(directory);

  return build_image_directory(output, async (stage) => {
    const packageDirectory = path.join(stage, "package");
    const previousDirectory = update ? path.resolve(update, "package") : undefined;
    await mkdir(packageDirectory, { recursive: true });
    const previous = previousDirectory && read_image_package_manifest(previousDirectory);
    const partitionFile = update && path.resolve(update, "partitions.json");
    const partitions =
      partitionFile && existsSync(partitionFile)
        ? JSON.parse(readFileSync(partitionFile, "utf8"))
        : [];
    const targetPage =
      correction &&
      previous &&
      previous.book.pages.find((page) => page.pageId === correction.pageId);
    const regions =
      targetPage?.regions.filter(
        ({ kind, regionId }) =>
          kind === "bubble" &&
          (BUBBLE_PART_PATTERN.exec(regionId)?.[1] ?? regionId) === correction.group,
      ) ?? [];
    const affected = new Set(regions.map(({ regionId }) => regionId));
    let request = { readingDirection, spreadPageIds };
    if (correction) {
      if (!affected.size) throw new Error("Bubble group is missing from the prepared image");
      const index = partitions.findIndex(
        (part) => part.pageId === correction.pageId && part.group === correction.group,
      );
      // 只传目标组上一次的文字归属。页面顺序与其它区域沿用已经校验的准备包。
      request = {
        previous: previousDirectory,
        repartition: correction,
        previousParts: partitions[index]?.parts,
        regions,
        messages: Object.fromEntries(
          previous.records
            .filter(
              ({ pageId, regionId }) => pageId === correction.pageId && affected.has(regionId),
            )
            .map(({ regionId, message }) => [regionId, message]),
        ),
        reserved: targetPage.regions
          .filter(({ regionId, parts }) => !parts && !affected.has(regionId))
          .map(({ regionId, box }) => ({ regionId, box })),
      };
      if (index < 0) partitions.push(correction);
      else partitions[index] = correction;
    }

    const prepared = await pixels(
      "prepare",
      { root, output: packageDirectory, selected, ...request },
      device,
    );
    let { records } = prepared;
    let book = { bookId: previous ? previous.book.bookId : randomUUID(), pages: prepared.pages };
    if (previous && previousDirectory && correction) {
      const pages = new Map(book.pages.map((page) => [page.pageId, page]));
      if (pages.size !== previous.book.pages.length)
        throw new Error("Image update requires the same scan");
      for (const page of previous.book.pages) {
        const next = pages.get(page.pageId);
        if (!next || next.sha256 !== page.sha256 || next.relativePath !== page.relativePath)
          throw new Error("Image update requires the same scan");

        const retained = [];
        for (const region of page.regions) {
          if (page.pageId === correction.pageId && affected.has(region.regionId)) continue;
          const members = region.parts
            ? []
            : [image_layout_area_path(page.pageId, region.regionId)];
          if (region.patch) members.push(region.patch.path, region.patch.mask);
          for (const member of members) {
            const destination = path.join(packageDirectory, member);
            await mkdir(path.dirname(destination), { recursive: true });
            copyFileSync(path.join(previousDirectory, member), destination);
          }
          retained.push(region);
        }
        if (page.pageId === correction.pageId) {
          const start = page.regions.findIndex(({ regionId }) => affected.has(regionId));
          retained.splice(start, 0, ...next.regions);
        }
        page.regions = retained;
      }
      let inserted = false;
      const replacements = records;
      records = previous.records.flatMap((record) => {
        if (record.pageId !== correction.pageId || !affected.has(record.regionId)) return [record];
        if (inserted) return [];
        inserted = true;
        return replacements;
      });
      book = previous.book;
    }
    read_image_book(book, records); // 补做结果只携带目标区域，合并后才校验整包。
    await mkdir(path.join(packageDirectory, "originals"), { recursive: true });
    for (const { original } of book.pages)
      copyFileSync(
        path.join(previousDirectory ?? root, original),
        path.join(packageDirectory, original),
      );
    await writeFile(path.join(packageDirectory, IMAGE_STATE_MEMBER), JSON.stringify(book));
    await writeFile(path.join(packageDirectory, "items.json"), JSON.stringify(records));
    // 后续局部消字仍可用同一次扫描定位新格。纠错记录留在工作目录。
    if (partitions.length)
      await writeFile(path.join(stage, "partitions.json"), JSON.stringify(partitions));
    return {
      pages: book.pages.length,
      items: select_image_regions(book).size,
      ...(prepared.runtime ? { runtime: prepared.runtime } : {}),
    };
  });
}

/** 由整泡或子格定位同一组，只改准备目录中的版式。 */
export function set_image_bubble_layout(directory, { pageId, regionId }, layout) {
  const root = path.resolve(directory, "package");
  const { book } = read_image_package_manifest(root);
  const page = book.pages.find((page) => page.pageId === pageId);
  const region = page?.regions.find((region) => region.regionId === regionId);
  if (!page || region?.kind !== "bubble") throw new Error("Unknown image bubble");
  const whole = page.regions.find(
    (region) => region.parts && (region.regionId === regionId || region.parts.includes(regionId)),
  );
  if (!whole) return { status: "repartition_required" };
  if (layout === "whole") whole.layout = layout;
  else delete whole.layout;
  replace_json(path.join(root, IMAGE_STATE_MEMBER), book);
  return { status: "prepared" };
}

const FONT_SIZE_BOX_ALLOWANCE = 1.1; // 放宽 10% 余量，仅拦截物理上连单字都无法容纳的明显过大字号。

/** 先核对整批字号与区域框尺寸合理性，再一次保存清单。空值清除固定字号。 */
export function set_image_font_sizes(directory, fontSizes) {
  const resolved = path.resolve(directory);
  const root = path.join(resolved, "package");
  const { book } = read_image_package_manifest(root);
  const sizes = read_image_font_sizes(book, fontSizes);
  for (const page of book.pages) {
    for (const region of page.regions) {
      const size = sizes.get(page.pageId + "/" + region.regionId);
      if (size === undefined) continue;
      if (size === null) {
        delete region.fontSize;
        continue;
      }
      const [, , width, height] = region.box;
      const limit = Math.min(width, height) * FONT_SIZE_BOX_ALLOWANCE;
      if (size > limit) {
        throw new Error(
          `Font size ${size} exceeds region ${region.regionId} box (${width}x${height}) on page ${page.pageId}`,
        );
      }
      region.fontSize = size;
    }
  }
  replace_json(path.join(root, IMAGE_STATE_MEMBER), book);
  return { directory: resolved, updated: sizes.size };
}

/** 先核对整批区域目标与包契约，再一次原子保存清单。 */
function update_image_regions(directory, updates, label, apply) {
  if (!Array.isArray(updates)) throw new Error(`Invalid image ${label}`);
  const resolved = path.resolve(directory);
  const root = path.join(resolved, "package");
  const { book, records } = read_image_package_manifest(root);
  const targets = new Map(
    book.pages.flatMap((page) =>
      page.regions.map((region) => [page.pageId + "/" + region.regionId, region]),
    ),
  );
  for (const item of updates) {
    if (!item || typeof item !== "object") throw new Error(`Invalid image ${label}`);
    const key = item.pageId + "/" + item.regionId;
    const region = targets.get(key);
    if (!targets.delete(key)) throw new Error(`Unknown or duplicate image ${label} target`);
    apply(region, item);
  }
  read_image_book(book, records); // 复用包契约校验修改后的字段类型与取值范围。
  replace_json(path.join(root, IMAGE_STATE_MEMBER), book);
  return { directory: resolved, updated: updates.length };
}

/** 批量校验后保存字色。未指定描边时清除旧实测值，恢复自动反色。 */
export function set_image_text_colors(directory, textColors) {
  return update_image_regions(
    directory,
    textColors,
    "text colors",
    (region, { textColor, strokeColor }) => {
      region.textColor = textColor;
      if (strokeColor === undefined || strokeColor === null) delete region.strokeColor;
      else region.strokeColor = strokeColor;
    },
  );
}

/** 先核对整批旋转角目标与范围契约，再一次保存清单。传 0 或 null 清除旋转归正。 */
export function set_image_angles(directory, angles) {
  return update_image_regions(directory, angles, "angles", (region, { angle }) => {
    if (angle === null || angle === 0) delete region.angle;
    else if (angle === undefined) throw new Error("Invalid image angles"); // 避免缺省字段经 Optional 放行后静默归正。
    else region.angle = angle;
  });
}
