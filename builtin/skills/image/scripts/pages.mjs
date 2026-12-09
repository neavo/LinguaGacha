import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, copyFileSync, renameSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import {
  IMAGE_STATE_MEMBER,
  read_image_package_manifest,
  read_image_font_sizes,
  resolve_raster_image_extension,
  image_layout_area_path,
  read_image_book,
  select_image_regions,
} from "@lg/image";
import { pixels } from "./inference.mjs";
/** 局部排版变更整册发布，中途失败保留旧清单。 */
function save_book(root, book) {
  const file = path.join(root, IMAGE_STATE_MEMBER);
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(book));
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 整册共享识别会话。选字前只生成原稿、候选区域和预览。 */
export async function scan(sources, directory, device = "gpu") {
  if (sources.length === 0) throw new Error("At least one source image is required");
  const target = path.resolve(directory);
  if (existsSync(target)) throw new Error("Image work directory already exists");
  const stage = path.join(path.dirname(target), `.${path.basename(target)}-${randomUUID()}`);
  await mkdir(path.join(stage, "originals"), { recursive: true });
  try {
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
    renameSync(stage, target);
    return {
      directory: target,
      pages: scanned.pages.map((page) => ({
        ...page,
        preview: path.join(target, "diagnostics", path.basename(page.preview)),
      })),
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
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

/** 纠正一个气泡组，生成可原子替换的完整资产。 */
export async function repartition(directory, correction, previous, output, options = {}) {
  return prepare_book(directory, [], output, { ...options, update: previous }, correction);
}

/** 子格编号保留原气泡组编号及分隔符。 */
function region_in_group(regionId, group) {
  return regionId === group || regionId.startsWith(group + "-");
}

/** 按原稿身份合并补做结果，整册落盘后一次发布。 */
export async function prepare_book(directory, selected, output, options = {}, correction) {
  const { device = "gpu", update } = options;
  const root = path.resolve(directory);
  const target = path.resolve(output);
  if (existsSync(target)) throw new Error("Image package work directory already exists");

  const stage = path.join(path.dirname(target), `.${path.basename(target)}-${randomUUID()}`);
  const packageDirectory = path.join(stage, "package");
  const previousDirectory = update ? path.resolve(update, "package") : undefined;
  await mkdir(packageDirectory, { recursive: true });
  try {
    const previous = previousDirectory && read_image_package_manifest(previousDirectory);
    const partitionFile = update && path.resolve(update, "partitions.json");
    let partitions =
      partitionFile && existsSync(partitionFile)
        ? JSON.parse(readFileSync(partitionFile, "utf8"))
        : [];
    const targetPage =
      correction &&
      previous &&
      previous.book.pages.find((page) => page.pageId === correction.pageId);
    const affected = new Set(
      targetPage && correction
        ? targetPage.regions
            .filter(({ regionId }) => region_in_group(regionId, correction.group))
            .map(({ regionId }) => regionId)
        : [],
    );
    if (correction) {
      if (!affected.size) throw new Error("Bubble group is missing from the prepared image");
      partitions = partitions.filter(
        (part) => part.pageId !== correction.pageId || part.group !== correction.group,
      );
      partitions.push(correction);
    } else if (previous && !selected.length) throw new Error("No image patch selected for update");

    const previousPages = new Map(
      previous ? previous.book.pages.map((page) => [page.pageId, page]) : [],
    );
    const requested = selected.flatMap((pick) => {
      const region = previousPages
        .get(pick.pageId)
        ?.regions.find(({ regionId }) => regionId === pick.regionId);
      return region?.parts
        ? region.parts.map((regionId) => ({
            pageId: pick.pageId,
            regionId,
            ...(pick.contour ? { contour: true } : {}),
          }))
        : [pick];
    });
    const prepared = await pixels(
      "prepare",
      {
        root,
        output: packageDirectory,
        selected: requested,
        partitions,
        variants: !previous || correction !== undefined,
        ...(previousDirectory ? { previous: previousDirectory } : {}),
        ...(correction && targetPage
          ? {
              repartition: { pageId: correction.pageId, group: correction.group },
              reserved: targetPage.regions
                .filter(({ regionId, parts }) => !parts && !affected.has(regionId))
                .map(({ regionId, box }) => ({ regionId, box })),
            }
          : {}),
      },
      device,
    );
    let { records } = prepared;
    let book = { bookId: previous ? previous.book.bookId : randomUUID(), pages: prepared.pages };
    if (previous && previousDirectory) {
      const pages = new Map(book.pages.map((page) => [page.pageId, page]));
      if (pages.size !== previous.book.pages.length)
        throw new Error("Image update requires the same scan");
      for (const page of previous.book.pages) {
        const next = pages.get(page.pageId);
        if (!next || next.sha256 !== page.sha256 || next.relativePath !== page.relativePath)
          throw new Error("Image update requires the same scan");

        const replacements = new Map(next.regions.map((region) => [region.regionId, region]));
        const retained = [];
        for (const region of page.regions) {
          if (page.pageId === correction?.pageId && affected.has(region.regionId)) continue;
          const replacement = replacements.get(region.regionId);
          // 局部补做沿用排版区域。未重算的补丁与覆盖掩码一起复制。
          const members = region.parts
            ? []
            : [image_layout_area_path(page.pageId, region.regionId)];
          if (replacement) {
            replacements.delete(region.regionId);
            region.patch = replacement.patch;
            region.textColor = replacement.textColor;
          } else if (region.patch) {
            members.push(region.patch.path, region.patch.mask);
          }
          for (const member of members) {
            const destination = path.join(packageDirectory, member);
            await mkdir(path.dirname(destination), { recursive: true });
            copyFileSync(path.join(previousDirectory, member), destination);
          }
          retained.push(region);
        }
        if (page.pageId === correction?.pageId) {
          const start = page.regions.findIndex(({ regionId }) => affected.has(regionId));
          retained.splice(start, 0, ...replacements.values());
        } else if (replacements.size) throw new Error("Image patch update contains a new region");
        page.regions = retained;
      }
      if (correction) {
        const oldRecords = new Map();
        for (const record of previous.records)
          if (record.pageId === correction.pageId && affected.has(record.regionId))
            oldRecords.set(record.regionId, record);
        records = records.map((record) => oldRecords.get(record.regionId) ?? record);
        let inserted = false;
        const replacements = records;
        records = previous.records.flatMap((record) => {
          if (record.pageId !== correction.pageId || !affected.has(record.regionId))
            return [record];
          if (inserted) return [];
          inserted = true;
          return replacements;
        });
      } else records = previous.records;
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
    renameSync(stage, target);
    return {
      directory: target,
      pages: book.pages.length,
      items: select_image_regions(book).size,
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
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
  save_book(root, book);
  return { status: "prepared" };
}

/** 先核对整批字号，再一次保存清单。空值清除固定字号。 */
export function set_image_font_sizes(directory, fontSizes) {
  const root = path.resolve(directory, "package");
  const { book } = read_image_package_manifest(root);
  const sizes = read_image_font_sizes(book, fontSizes);
  for (const page of book.pages) {
    for (const region of page.regions) {
      const size = sizes.get(page.pageId + "/" + region.regionId);
      if (size === null) delete region.fontSize;
      else if (size !== undefined) region.fontSize = size;
    }
  }
  save_book(root, book);
}

/** 先核对整批文字颜色目标与 RGB 契约，再一次保存清单。 */
export function set_image_text_colors(directory, textColors) {
  if (!Array.isArray(textColors)) throw new Error("Invalid image text colors");
  const root = path.resolve(directory, "package");
  const { book, records } = read_image_package_manifest(root);
  const targets = new Map(
    book.pages.flatMap((page) =>
      page.regions.map((region) => [page.pageId + "/" + region.regionId, region]),
    ),
  );
  for (const { pageId, regionId, textColor } of textColors) {
    const key = pageId + "/" + regionId;
    const region = targets.get(key);
    if (!targets.delete(key)) throw new Error("Unknown or duplicate image text color target");
    region.textColor = textColor;
  }
  read_image_book(book, records); // 复用包契约校验 RGB 三通道整数范围。
  save_book(root, book);
}
