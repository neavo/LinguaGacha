import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";
import { extract_pdf_image_boxes, render_pdf_pages } from "./document.mjs";
import { is_pdf_region_in_bounds } from "./markdown.mjs";
import {
  err_msg,
  index_project_items,
  is_non_empty,
  read_package_meta,
  validate_dst_markdown,
} from "./shared.mjs";

const SHARD_TARGET_PAGES = 10; // 每片目标页数，对齐图片 QA。
const SHARD_MAX_PAGES = 15; // 单片页数上限，超出时按目标页数在资产内均分。
const REVIEW_BATCH_MAX_PAGES = 5; // 常规单批最多并发看图页数，对齐图片 QA。
const REVIEW_SPREAD_BATCH_MAX_PAGES = 3; // 含宽幅跨页时收紧单批画幅密度。
const SPREAD_ASPECT_RATIO = 1.4; // 单页宽高比达到该值视为宽幅页。
const BATCH_TEXT_MAX_BYTES = 14 * 1024; // 低于 `workspace_run` 16 KiB stdout 截断上限。
const REVIEW_DST_PREVIEW_CHARS = 120; // 复核批次中每页译稿紧凑预览长度。
const VALID_STATUSES = new Set(["PROCESSED", "EXCLUDED", "NONE"]); // 允许写入工程条目的合法状态集合。
const REVIEW_MODES = new Set(["visual", "all"]); // 允许的视觉复核筛选模式：分级看图或全册看图。
const VISUAL_REVIEW_FEATURES = new Set([
  // 默认视觉复核须覆盖的特殊版面元素与零渲染异常探针。
  "image",
  "table",
  "math",
  "background",
  "original",
  "replacement_char",
  "blank_page",
]);

/** 判断值是否为普通键值对象（排除 null 与数组）。 */
const is_record = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 支持直接传计划对象或工作区内 JSON 路径。 */
const read_plan = (input) =>
  typeof input === "string" ? JSON.parse(readFileSync(input, "utf8")) : input;

/** 校验可选数组字段：缺省返回 `null`，非数组直接报错。 */
function require_optional_array(value, field) {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  return value;
}

/** 按页数均分复核分片（对齐图片 QA）：不超过上限不拆，超出按目标页数均分，不硬编码并发槽。 */
function split_into_shards(pages) {
  if (pages.length <= SHARD_MAX_PAGES) return [pages];
  const count = Math.max(2, Math.round(pages.length / SHARD_TARGET_PAGES)); // 拆片总数。
  const base = Math.floor(pages.length / count); // 每片基准页数。
  const extra = pages.length % count; // 前置多分配 1 页的分片数。
  const groups = [];
  for (let i = 0, offset = 0; i < count; i++) {
    const size = base + (i < extra ? 1 : 0);
    groups.push(pages.slice(offset, offset + size));
    offset += size;
  }
  return groups;
}

/** 大组优先占并发槽并统一编号 `s1..sN`，缩短并发长尾。 */
function finalize_shards(rawShards) {
  return rawShards
    .sort((a, b) => b.pageCount - a.pageCount)
    .map((shard, index) => ({ shardId: `s${index + 1}`, ...shard }));
}

/** 校验 `background` 配置（`null` 表示清除，对象须落在目标原页边界内）。 */
function validate_background(background, pageBounds, label) {
  if (background === null) return null;
  if (!is_record(background))
    throw new Error(`${label}: background must be null or { page, x, y, width, height }.`);
  const { page, x, y, width, height } = background;
  const bounds = pageBounds?.[page];
  if (!Number.isInteger(page) || !bounds)
    throw new Error(`${label}: background page ${String(page)} is outside the document.`);
  if (!is_pdf_region_in_bounds(background, bounds))
    throw new Error(
      `${label}: background region exceeds page ${page} bounds ${bounds.width}x${bounds.height}.`,
    );
  return { page, x, y, width, height };
}

/** 校验并归一化单条 `pageConfig`（`omit` / `background`）。 */
function normalize_page_config(config, asset, label) {
  if (!is_record(config) || !Number.isInteger(config.page))
    throw new Error(`${label}: pageConfig requires integer page.`);
  if (config.page < 1 || config.page > asset.totalPages)
    throw new Error(`${label}: pageConfig page ${config.page} is outside document.`);
  const out = { page: config.page };
  if (config.omit !== undefined) {
    if (typeof config.omit !== "boolean")
      throw new Error(`${label}: page ${config.page} omit must be boolean.`);
    out.omit = config.omit;
  }
  if (config.background !== undefined) {
    out.background = validate_background(
      config.background,
      asset.pageBounds,
      `${label} p.${config.page}`,
    );
  }
  if (out.omit === undefined && out.background === undefined)
    throw new Error(`${label}: pageConfig for page ${config.page} must set omit or background.`);
  return out;
}

/** 校验单条复核 `itemUpdate` 的状态、空译稿约束与译稿 Markdown 合法性，供写盘与收拢共用。 */
function validate_review_item_update(update, asset, pageLabel) {
  if (update.status !== undefined && !VALID_STATUSES.has(update.status))
    throw new Error(`itemUpdate invalid status: ${String(update.status)}`);
  if (
    (update.status === "EXCLUDED" || update.status === "NONE") &&
    update.dst !== undefined &&
    update.dst !== ""
  )
    throw new Error(`itemUpdate ${update.status} must not carry non-empty dst.`);
  if (typeof update.dst === "string") validate_dst_markdown(update.dst, pageLabel, asset);
  else if (update.dst !== undefined) throw new Error("itemUpdate dst must be a string.");
}

/** 零渲染读取输出 PDF 每页尺寸与轻量健康信号（替换字符与空白页），不解码像素。 */
async function inspect_output_pdf_pages(pdfPath) {
  const doc = new mupdf.PDFDocument(await readFile(pdfPath));
  try {
    const pages = []; // 输出 PDF 各页尺寸与零渲染健康探针结果。
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const stext = page.toStructuredText("");
        let text = "";
        try {
          text = stext.asText();
        } finally {
          stext.destroy();
        }
        pages.push({
          outPage: i + 1,
          width: x1 - x0,
          height: y1 - y0,
          hasReplacementChar: text.includes("\uFFFD"),
          isTextEmpty: text.trim() === "",
        });
      } finally {
        page.destroy();
      }
    }
    return pages;
  } finally {
    doc.destroy();
  }
}

/** 解析复核计划、分片与资产上下文。 */
function resolve_shard_context(planInput, shardId) {
  const plan = read_plan(planInput);
  if (plan?.kind !== "review") throw new Error(`Invalid PDF review plan: ${String(plan?.kind)}`);
  const shard = (plan.shards ?? []).find((entry) => entry.shardId === shardId);
  if (!shard) throw new Error(`Unknown PDF review shardId: ${shardId}`);
  const asset = plan.assets?.[shard.asset_path];
  if (!asset) throw new Error(`Missing asset metadata in review plan: ${shard.asset_path}`);
  return { plan, shard, asset };
}

/** 根据 `sourcePages`（查精确页表 `pages`）、旧包显式 `reviewPages` 或分级 `mode` 筛选待复核输出页。 */
function select_review_pages(target, enrichedPages, hasPageMap, mode) {
  if (Array.isArray(target.sourcePages) && target.sourcePages.length > 0) {
    if (!hasPageMap) {
      throw new Error(
        `Review target ${target.asset_path}: sourcePages requires pages from writeback.mjs (pass reviewPages for legacy packages).`,
      );
    }
    const changed = new Set(target.sourcePages); // 本轮改动的原稿页码集合。
    const hitIndices = new Set(); // 命中的输出页下标（含紧邻保留原页衔接页）。
    enrichedPages.forEach((entry, idx) => {
      if (entry.sourcePages.some((p) => changed.has(p))) {
        hitIndices.add(idx);
        if (idx > 0 && enrichedPages[idx - 1].kind === "original") hitIndices.add(idx - 1);
        if (idx + 1 < enrichedPages.length && enrichedPages[idx + 1].kind === "original")
          hitIndices.add(idx + 1);
      }
    });
    return [...hitIndices].sort((a, b) => a - b).map((i) => enrichedPages[i]);
  }
  if (Array.isArray(target.reviewPages) && target.reviewPages.length > 0) {
    const requested = new Set(target.reviewPages.filter((p) => Number.isInteger(p) && p >= 1));
    return enrichedPages.filter((entry) => requested.has(entry.outPage));
  }
  if (mode === "visual" && hasPageMap) {
    return enrichedPages.filter((entry) =>
      entry.features.some((feature) => VISUAL_REVIEW_FEATURES.has(feature)),
    );
  }
  return enrichedPages;
}

/**
 * 为写回生成的输出 PDF 创建子代理视觉复核分片计划（零渲染秒级完成）。
 * 默认 `mode: "visual"`：仅筛选含嵌图/表格/公式/背景/保留原页及健康告警页，跳过纯文本流式页。
 * 定点复核传 `target.sourcePages`（按写回精确页表反算受影响输出页）或旧包传 `target.reviewPages`。
 */
export async function planReview(targetsInput, options = {}) {
  const loaded = read_plan(targetsInput);
  const targets = Array.isArray(loaded) ? loaded : [loaded]; // 归一化后的写回产物列表。
  if (!targets.length) throw new Error("Expected at least one rendered PDF target.");

  const defaultMode = options?.mode ?? "visual"; // 全局默认筛选模式。
  if (!REVIEW_MODES.has(defaultMode))
    throw new Error(`Invalid PDF review mode: ${String(defaultMode)}`);

  const assetPaths = new Set(); // 资产去重集合。
  const assets = {}; // 按 `asset_path` 索引的资产元数据与嵌图参考框。
  const rawShards = []; // 未排序编号的原始分片列表。
  let totalPages = 0; // 实际纳入复核的输出页总数。
  let totalOutputPages = 0; // 全部输出 PDF 页数总和。
  let skippedPureTextPages = 0; // 分级模式下跳过的纯文本流式输出页数。

  for (const target of targets) {
    if (!is_non_empty(target?.asset_path) || assetPaths.has(target.asset_path))
      throw new Error("Each review target requires a unique non-empty asset_path.");
    const pdfInput = target.pdf_path ?? target.path;
    if (!is_non_empty(pdfInput))
      throw new Error(`Review target ${target.asset_path} requires pdf_path (or path).`);
    if (target.pages !== undefined && !Array.isArray(target.pages))
      throw new Error(`Review target ${target.asset_path}: pages must be an array.`);
    const mode = target.mode ?? defaultMode;
    if (!REVIEW_MODES.has(mode))
      throw new Error(`Review target ${target.asset_path}: invalid mode ${String(mode)}.`);
    assetPaths.add(target.asset_path);

    const pkg = await read_package_meta(target.asset_path, target.source_dir);
    const pdfPath = path.resolve(pdfInput);
    const outPages = await inspect_output_pdf_pages(pdfPath);
    if (!outPages.length) continue;
    totalOutputPages += outPages.length;

    const pageMap = Array.isArray(target.pages) && target.pages.length ? target.pages : null; // 写回生成的精确输出页表。
    const pageMetaByOut = new Map((pageMap ?? []).map((entry) => [entry.outPage, entry]));
    const enrichedPages = outPages.map((info) => {
      const meta = pageMetaByOut.get(info.outPage);
      const features = [...(meta?.features ?? [])];
      if (info.hasReplacementChar && !features.includes("replacement_char"))
        features.push("replacement_char");
      if (
        info.isTextEmpty &&
        meta?.kind === "translated" &&
        !features.includes("image") &&
        !features.includes("blank_page")
      )
        features.push("blank_page");
      return {
        outPage: info.outPage,
        width: info.width,
        height: info.height,
        kind: meta?.kind ?? null,
        sourcePages: meta?.sourcePages ?? [],
        features,
      };
    });

    const records = select_review_pages(target, enrichedPages, Boolean(pageMap), mode);
    if (
      mode === "visual" &&
      pageMap &&
      !target.sourcePages?.length &&
      !target.reviewPages?.length
    ) {
      skippedPureTextPages += outPages.length - records.length;
    }

    // 仅对待核嵌图页提取原稿位图参考框，供子代理修框时对照坐标。
    const imageSourcePages = new Set();
    for (const entry of records) {
      if (entry.features.includes("image")) {
        for (const sp of entry.sourcePages) imageSourcePages.add(sp);
      }
    }
    const imageBoxes = imageSourcePages.size
      ? extract_pdf_image_boxes(await readFile(pkg.source_pdf), [...imageSourcePages])
      : {};

    assets[pkg.asset_path] = {
      asset_path: pkg.asset_path,
      source_dir: pkg.source_dir,
      source_pdf: pkg.source_pdf,
      pdf_path: pdfPath,
      digest: pkg.digest,
      totalPages: pkg.totalPages,
      outputPages: outPages.length,
      pageBounds: pkg.pageBounds,
      ...(Object.keys(imageBoxes).length ? { imageBoxes } : {}),
    };
    if (!records.length) continue;

    for (const group of split_into_shards(records)) {
      rawShards.push({ asset_path: pkg.asset_path, pageCount: group.length, pages: group });
      totalPages += group.length;
    }
  }

  return {
    kind: "review",
    mode: defaultMode,
    totalOutputPages,
    totalPages,
    skippedPureTextPages,
    assets,
    shards: finalize_shards(rawShards),
  };
}

/** 构造单页视觉复核文本块（附页面类型、视觉特性、原稿条目摘要与嵌图参考坐标）。 */
function format_review_page(page, index, total, asset, itemByRow) {
  const kindTag = page.kind ? page.kind.toUpperCase() : "UNKNOWN";
  const featTag = page.features?.length ? ` | features=[${page.features.join(",")}]` : "";
  const srcList = page.sourcePages.length ? page.sourcePages.join(",") : "?";
  const lines = [
    `=== [${index + 1}/${total}] ${asset.asset_path} | outPage=${page.outPage} (${Math.round(page.width)}x${Math.round(page.height)}pt) | ${kindTag}${featTag} | sourcePages=[${srcList}] ===`,
  ];
  for (const srcPage of page.sourcePages) {
    const item = itemByRow.get(`${asset.asset_path}\0${srcPage - 1}`);
    const preview = (item?.dst ?? "").replace(/\s+/gu, " ").slice(0, REVIEW_DST_PREVIEW_CHARS);
    const boxes = asset.imageBoxes?.[srcPage];
    const boxNote = boxes?.length
      ? ` | imageBlocks=${boxes.map((b) => `${b.x},${b.y},${b.width},${b.height}`).join(";")}`
      : "";
    lines.push(
      `  p.${srcPage} #${item?.item_id ?? "?"} [${item?.status ?? "UNBOUND"}] dst(${(item?.dst ?? "").length}c)${boxNote}: ${preview}`,
    );
  }
  return lines.join("\n");
}

/** 按图数上限（常规 <= 5、含宽幅页 <= 3）和 `14 KiB` 字节上限切分复核批次。 */
function build_review_batches(entries) {
  const batches = []; // 按消费顺序排列的复核批次列表。
  for (const entry of entries) {
    const textBytes = Buffer.byteLength(entry.text);
    let batch = batches.at(-1);
    const maxPages =
      batch?.hasSpread || entry.isSpread ? REVIEW_SPREAD_BATCH_MAX_PAGES : REVIEW_BATCH_MAX_PAGES;
    if (
      !batch ||
      batch.pages.length >= maxPages ||
      batch.bytes + 1 + textBytes > BATCH_TEXT_MAX_BYTES
    ) {
      batch = { pages: [], compactText: "", bytes: 0, hasSpread: false };
      batches.push(batch);
    }
    batch.pages.push(entry.pageNum);
    batch.hasSpread ||= entry.isSpread;
    batch.compactText += (batch.compactText ? "\n" : "") + entry.text;
    batch.bytes = Buffer.byteLength(batch.compactText);
  }
  return batches;
}

/**
 * 复核子代理按批次读取分片并懒渲染本批输出 PDF PNG（矢量自动拉满 `1600 px`），超末批返回 `null`。
 */
export async function loadReviewBatch(planInput, shardId, batchIndex, items, outDir) {
  const { shard, asset } = resolve_shard_context(planInput, shardId);
  if (!Number.isInteger(batchIndex) || batchIndex < 0)
    throw new Error(`Invalid batchIndex: ${String(batchIndex)}`);

  const itemByKey = index_project_items(items, new Set([shard.asset_path])); // 工程条目索引，用于拼装译稿摘要。
  let unboundEntries = 0; // 未匹配到工程快照的原稿页计数。
  const formatted = shard.pages.map((page, idx) => {
    for (const srcPage of page.sourcePages) {
      if (!itemByKey.has(`${shard.asset_path}\0${srcPage - 1}`)) unboundEntries++;
    }
    return {
      pageNum: page.outPage,
      isSpread: page.height > 0 && page.width / page.height >= SPREAD_ASPECT_RATIO,
      text: format_review_page(page, idx, shard.pages.length, asset, itemByKey),
    };
  });

  const batches = build_review_batches(formatted);
  if (batchIndex >= batches.length) return null;

  const batch = batches[batchIndex];
  const targetOutDir = path.resolve(outDir); // 本批输出页 PNG 落盘目录。
  await mkdir(targetOutDir, { recursive: true });
  const pngs = render_pdf_pages(
    await readFile(asset.pdf_path),
    batch.pages.map((page) => ({ page })),
  );
  const imageFiles = await Promise.all(
    batch.pages.map(async (page, idx) => {
      const file = path.join(targetOutDir, `${shardId}-out-p${String(page).padStart(4, "0")}.png`);
      await writeFile(file, pngs[idx]);
      return file;
    }),
  );

  const header = `digest=${asset.digest} | sourcePdf=${asset.source_pdf} | outputPdf=${asset.pdf_path} | batch=${batchIndex + 1}/${batches.length}\n`;
  return {
    shardId,
    asset_path: shard.asset_path,
    digest: asset.digest,
    source_pdf: asset.source_pdf,
    batchIndex,
    totalBatches: batches.length,
    pages: batch.pages,
    imageFiles,
    compactText: header + batch.compactText,
    unboundEntries,
  };
}

/**
 * 复核子代理逐批写盘入口：先离线校验修订译稿语法、公式、`pdf-image:` 与配置契约，
 * 全部通过后原子追加 1 行 JSONL。
 */
export async function writeReviewBatch(planInput, shardId, outFile, record) {
  const { shard, asset } = resolve_shard_context(planInput, shardId);
  if (!is_record(record)) throw new Error("Review batch record must be a JSON object.");

  const allowedOutPages = new Set(shard.pages.map((page) => page.outPage)); // 本分片允许签收的输出页集合。
  if (!Array.isArray(record.reviewedPages) || !record.reviewedPages.length)
    throw new Error("Review batch record requires a non-empty reviewedPages array.");
  for (const outPage of record.reviewedPages) {
    if (!Number.isInteger(outPage) || !allowedOutPages.has(outPage))
      throw new Error(`Invalid or out-of-shard outPage in reviewedPages: ${String(outPage)}`);
  }

  const normalized = {
    asset_path: shard.asset_path,
    shardId,
    reviewedPages: [...new Set(record.reviewedPages)],
  }; // 校验归一化后的单行 JSONL 载荷。
  const processedPages = new Set(); // 本批明确置为 `PROCESSED` 的原页，用于拦截同批 `omit: true` 矛盾。

  const rawUpdates = require_optional_array(record.itemUpdates, "itemUpdates");
  if (rawUpdates) {
    const updates = rawUpdates.map((u) => {
      if (
        !is_record(u) ||
        (!Number.isInteger(u.page) && !Number.isInteger(u.item_id)) ||
        (u.dst === undefined && u.status === undefined)
      )
        throw new Error(`Invalid review itemUpdate: ${JSON.stringify(u)}`);
      if (u.page !== undefined && (u.page < 1 || u.page > asset.totalPages))
        throw new Error(`itemUpdate page ${u.page} is outside document.`);
      validate_review_item_update(u, asset, u.page ?? `item#${u.item_id}`);
      if (u.page !== undefined && u.status === "PROCESSED") processedPages.add(u.page);
      return {
        ...(u.page !== undefined ? { page: u.page } : {}),
        ...(u.item_id !== undefined ? { item_id: u.item_id } : {}),
        ...(u.status !== undefined ? { status: u.status } : {}),
        ...(u.dst !== undefined ? { dst: u.dst } : {}),
      };
    });
    if (updates.length) normalized.itemUpdates = updates;
  }

  const rawConfigs = require_optional_array(record.pageConfigs, "pageConfigs");
  if (rawConfigs) {
    const configs = rawConfigs.map((cfg) => normalize_page_config(cfg, asset, "review"));
    for (const cfg of configs) {
      if (cfg.omit === true && processedPages.has(cfg.page))
        throw new Error(`Page ${cfg.page}: omit=true conflicts with status=PROCESSED.`);
    }
    if (configs.length) normalized.pageConfigs = configs;
  }

  const rawMinors = require_optional_array(record.acceptedMinor, "acceptedMinor");
  if (rawMinors) {
    const minors = rawMinors.filter(is_non_empty).map((text) => text.trim());
    if (minors.length) normalized.acceptedMinor = minors;
  }

  const rawUnresolved = require_optional_array(record.unresolved, "unresolved");
  if (rawUnresolved) {
    const list = rawUnresolved.map((u) => {
      if (!is_record(u) || !is_non_empty(u.issue))
        throw new Error(`Invalid review unresolved item: ${JSON.stringify(u)}`);
      return {
        ...(Number.isInteger(u.outPage) ? { outPage: u.outPage } : {}),
        ...(Number.isInteger(u.page) ? { page: u.page } : {}),
        issue: u.issue.trim(),
      };
    });
    if (list.length) normalized.unresolved = list;
  }

  const targetFile = path.resolve(outFile);
  await mkdir(path.dirname(targetFile), { recursive: true });
  await appendFile(targetFile, `${JSON.stringify(normalized)}\n`, "utf8");
  return { ok: true, file: targetFile, count: normalized.reviewedPages.length };
}

/** 提取子代理结果文件简短来源标识。 */
function result_source(filePath) {
  const dir = path.basename(path.dirname(filePath));
  return dir && dir !== "pdf" && dir !== "work" ? dir : path.basename(filePath);
}

/**
 * 汇总全部已落盘复核 JSONL，核验输出页覆盖率与跨文件冲突，
 * 直接输出绑定最新 `fp` 的可提交 `itemUpdates` 与 `pageConfigsByAsset`。
 */
export function mergeReview(planInput, resultFiles, items) {
  const plan = read_plan(planInput);
  if (plan?.kind !== "review") throw new Error(`Invalid PDF review plan: ${String(plan?.kind)}`);
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles; // 归一化后的结果文件列表。
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths.");

  const assetPaths = new Set(Object.keys(plan.assets ?? {}));
  const itemByKey = index_project_items(items, assetPaths); // `(file_path, row_number) -> item`。
  const itemById = new Map(
    items
      .filter((item) => assetPaths.has(item?.file_path) && Number.isInteger(item.item_id))
      .map((item) => [item.item_id, item]),
  ); // `item_id -> item`，用于直接按 ID 解析修订项。

  const expectedMap = new Map(); // `asset_path\0outPage -> 计划输出页信息`，用于统计覆盖与缺口。
  for (const shard of plan.shards ?? []) {
    for (const page of shard.pages) {
      expectedMap.set(`${shard.asset_path}\0${page.outPage}`, {
        asset_path: shard.asset_path,
        outPage: page.outPage,
        sourcePages: page.sourcePages,
      });
    }
  }

  const coveredKeys = new Set(); // 已确认复核的输出页键集合。
  const updatesById = new Map(); // `item_id -> { update, source, filePath }`，同文件后写覆盖前写，跨文件异值判冲突。
  const itemConflicts = []; // 跨子代理对同一条目给出异值修订的冲突清单。
  const configByPage = new Map(); // `asset_path\0page -> 合并后的 pageConfig`。
  const acceptedMinor = []; // 放行的轻微版式瑕疵汇总。
  const unresolved = []; // 待主代理仲裁或记入交付说明的未决项。
  const issues = []; // JSONL 解析错误、越界页、非法更新或配置冲突明细。

  /** 登记单条条目修订；同结果文件允许后批覆写，跨文件异值记入冲突列表。 */
  const record_update = (item, patch, source, filePath) => {
    const clean = {
      item_id: item.item_id,
      fp: item.fp,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.dst !== undefined ? { dst: patch.dst } : {}),
    };
    const existing = updatesById.get(item.item_id);
    if (!existing || existing.filePath === filePath) {
      updatesById.set(item.item_id, { update: clean, source, filePath });
      return;
    }
    if (existing.update.status !== clean.status || existing.update.dst !== clean.dst) {
      itemConflicts.push({
        item_id: item.item_id,
        file_path: item.file_path,
        page: item.row_number + 1,
        existing: { update: existing.update, source: existing.source },
        incoming: { update: clean, source },
      });
    }
  };

  for (const file of files) {
    const filePath = path.resolve(file);
    const source = result_source(filePath);
    let raw;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (error) {
      issues.push({ file: filePath, source, reason: "unreadable_file", detail: err_msg(error) });
      continue;
    }
    const lines = raw
      .split(/\r?\n/u)
      .map((line, idx) => ({ line: line.trim(), number: idx + 1 }))
      .filter(({ line }) => line !== "");
    if (!lines.length) {
      issues.push({ file: filePath, source, reason: "empty_result" });
      continue;
    }

    for (const { line, number } of lines) {
      const push_issue = (reason, extra = {}) =>
        issues.push({ file: filePath, source, line: number, reason, ...extra });

      let data;
      try {
        data = JSON.parse(line);
      } catch (error) {
        push_issue("invalid_jsonl", { detail: err_msg(error) });
        continue;
      }
      const assetPath = data?.asset_path;
      const asset = plan.assets?.[assetPath];
      if (!is_record(data) || !asset) {
        push_issue("unknown_asset", { assetPath });
        continue;
      }

      for (const outPage of Array.isArray(data.reviewedPages) ? data.reviewedPages : []) {
        const key = `${assetPath}\0${outPage}`;
        if (expectedMap.has(key)) coveredKeys.add(key);
        else push_issue("unexpected_out_page", { asset_path: assetPath, outPage });
      }
      for (const u of Array.isArray(data.itemUpdates) ? data.itemUpdates : []) {
        if (!is_record(u) || (u.dst === undefined && u.status === undefined)) {
          push_issue("invalid_item_update", { asset_path: assetPath, update: u });
          continue;
        }
        const item =
          u.item_id !== undefined
            ? itemById.get(u.item_id)
            : itemByKey.get(`${assetPath}\0${u.page - 1}`);
        if (!item || item.file_path !== assetPath) {
          push_issue("unbound_item", { asset_path: assetPath, update: u });
          continue;
        }
        const pageNum = item.row_number + 1;
        try {
          validate_review_item_update(u, asset, pageNum);
        } catch (error) {
          push_issue("invalid_item_update", {
            asset_path: assetPath,
            page: pageNum,
            detail: err_msg(error),
          });
          continue;
        }
        record_update(item, u, source, filePath);
      }
      for (const minor of Array.isArray(data.acceptedMinor) ? data.acceptedMinor : []) {
        if (is_non_empty(minor)) acceptedMinor.push(`[${assetPath}] ${minor.trim()}`);
      }
      for (const cfg of Array.isArray(data.pageConfigs) ? data.pageConfigs : []) {
        try {
          const clean = normalize_page_config(cfg, asset, "mergeReview");
          const key = `${assetPath}\0${clean.page}`;
          const existing = configByPage.get(key) ?? { asset_path: assetPath, page: clean.page };
          if (clean.omit !== undefined) existing.omit = clean.omit;
          if (clean.background !== undefined) existing.background = clean.background;
          configByPage.set(key, existing);
        } catch (error) {
          push_issue("invalid_page_config", { detail: err_msg(error) });
        }
      }
      for (const u of Array.isArray(data.unresolved) ? data.unresolved : []) {
        unresolved.push({ asset_path: assetPath, source, ...u });
      }
    }
  }

  // `omit: true` 联动校验与补齐 `EXCLUDED`：拦截跨行或沿用快照的 `PROCESSED` 矛盾，无冲突时自动补写 `EXCLUDED`。
  const pageConfigsByAsset = {}; // `asset_path -> 按原页序排列的 pageConfig 列表`。
  for (const cfg of configByPage.values()) {
    const { asset_path, ...rest } = cfg;
    (pageConfigsByAsset[asset_path] ??= []).push(rest);
    if (rest.omit === true) {
      const item = itemByKey.get(`${asset_path}\0${rest.page - 1}`);
      if (!item) continue;
      const existing = updatesById.get(item.item_id);
      const conflictsWithProcessed =
        existing?.update.status === "PROCESSED" ||
        (existing !== undefined &&
          existing.update.status === undefined &&
          item.status === "PROCESSED");
      if (conflictsWithProcessed) {
        issues.push({
          reason: "omit_status_conflict",
          asset_path,
          page: rest.page,
          item_id: item.item_id,
        });
      } else if (!existing && item.status !== "EXCLUDED") {
        updatesById.set(item.item_id, {
          update: { item_id: item.item_id, fp: item.fp, status: "EXCLUDED" },
          source: "omit-sync",
          filePath: null,
        });
      }
    }
  }
  for (const list of Object.values(pageConfigsByAsset)) list.sort((a, b) => a.page - b.page);

  const conflictedIds = new Set(itemConflicts.map((conflict) => conflict.item_id));
  const itemUpdates = [...updatesById.entries()]
    .filter(([id]) => !conflictedIds.has(id))
    .map(([, record]) => record.update); // 剔除冲突项后的可提交 `items.updates`。

  const missingPages = []; // 计划内尚未签收的输出页清单。
  for (const [key, entry] of expectedMap.entries()) {
    if (!coveredKeys.has(key)) missingPages.push(entry);
  }

  return {
    complete:
      missingPages.length === 0 &&
      itemConflicts.length === 0 &&
      unresolved.length === 0 &&
      issues.length === 0,
    stats: {
      totalPages: expectedMap.size,
      coveredPages: expectedMap.size - missingPages.length,
      missingPages: missingPages.length,
      itemUpdates: itemUpdates.length,
      pageConfigAssets: Object.keys(pageConfigsByAsset).length,
      unresolved: unresolved.length,
      issues: issues.length,
    },
    missingPages,
    itemConflicts,
    issues,
    itemUpdates,
    pageConfigsByAsset,
    acceptedMinor,
    unresolved,
  };
}

/**
 * 批量更新包内 `items.json` 的 `omit` / `background`（严格保持 `message` 与数组顺序不变）并重打包为 `.generic`。
 * 产出的 `output_path` 直接交给 `files.replaces`（`inheritance_mode: "inherit"`）提交，已有译稿自动继承。
 */
export async function applyPageConfigs(sourceDir, configs, outputPath) {
  if (!Array.isArray(configs) || !configs.length)
    throw new Error("Expected a non-empty configs array.");
  const { pack, read_generic_items } = await import("@lg/generic");
  const resolvedSource = path.resolve(sourceDir); // 源包展开目录绝对路径。
  const items = read_generic_items(
    JSON.parse(await readFile(path.join(resolvedSource, "items.json"), "utf8")),
  );
  const pageBounds = Object.fromEntries(
    items.map((record) => [record.page, { width: record.width, height: record.height }]),
  ); // 原页尺寸表，用于校验 `background` 区域边界。
  const updatedPages = []; // 本次实际修改配置的原页码列表。
  const nextItems = items.map((record) => ({ ...record }));
  const pseudoAsset = { totalPages: nextItems.length, pageBounds };

  for (const cfg of configs) {
    const clean = normalize_page_config(cfg, pseudoAsset, "applyPageConfigs");
    const target = nextItems[clean.page - 1];
    if (target.page !== clean.page)
      throw new Error(`Package items.json page mismatch at row ${clean.page - 1}.`);
    if (clean.omit !== undefined) target.omit = clean.omit;
    if (clean.background !== undefined) target.background = clean.background;
    updatedPages.push(clean.page);
  }

  const targetOutput = path.resolve(outputPath); // 新 `.generic` 包输出路径。
  await mkdir(path.dirname(targetOutput), { recursive: true });
  const tempDir = await mkdtemp(path.join(path.dirname(targetOutput), ".pdf-repack-")); // 临时装包目录，封包后清理。
  try {
    await cp(resolvedSource, tempDir, { recursive: true });
    await writeFile(path.join(tempDir, "items.json"), JSON.stringify(nextItems));
    return {
      ...(await pack(tempDir, targetOutput)),
      updatedPages: [...new Set(updatedPages)].sort((a, b) => a - b),
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
