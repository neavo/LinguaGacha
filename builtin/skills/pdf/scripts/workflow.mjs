import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";
import { extract_pdf_image_boxes, render_pdf_pages } from "./document.mjs";
import { is_pdf_region_in_bounds, validate_pdf_page_markdown } from "./markdown.mjs";

const SUBAGENT_SLOTS = 4; // 与宿主子代理并发槽上限对齐，高频页数段优先铺满并发槽。
const BATCH_MAX_PAGES = Object.freeze({ translate: 2, review: 4 }); // 单批最多并发看图页数，防视觉稀释。
const BATCH_TEXT_MAX_BYTES = 14 * 1024; // 低于 `workspace_run` 16 KiB stdout 截断上限。
const BOUNDARY_PREVIEW_CHARS = 250; // 分片首尾只读邻页摘要长度，缓解跨片断句误译。
const REVIEW_DST_PREVIEW_CHARS = 120; // 复核批次中每页译稿紧凑预览长度。
const SHARD_SPEC = Object.freeze({
  // 按任务类型约束单片最小/目标/最大页数。
  translate: { min: 4, target: 8, max: 10 },
  review: { min: 5, target: 10, max: 12 },
});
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
const PLACEHOLDER_PATTERN = /\[PAGE \d+ - (?:NO TEXT|DUPLICATED PAGE)\]/u; // 导入防冲突占位标记，严禁进入译稿 `dst`。
const CONTINUATION_NOTE = "\n[本页原文过长，续文见下一批，请待末批读完再调用 writeBatch 写入本页]"; // 超长单页分块提示。
const SENTENCE_END_CHARS = new Set("。！？.!?…」』”’\"'》»】）)>`|:：;；*"); // 常见多语种句末/块尾字符，用于跨页断句启发检测。
const BLOCK_START_PATTERN = /^(?:#|!\[|\||```|\$\$|\[\^|>|- |\* |\d+\.)/u; // 新独立块起始标记，不视为承接上页半句。
const BLOCK_END_PATTERN = /^(?:#|!\[|\||```|\$\$)/u; // 独立块结尾标记，不视为未闭合正文句。
const CONTINUATION_START_PATTERN = /^(?:……|\.\.\.|[，、。；：]|[a-z])/u; // 典型跨页续句或残留省略号开头。

/** 判断值是否为普通键值对象（排除 null 与数组）。 */
const is_record = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** 判断值是否为非空白字符串。 */
const is_non_empty = (v) => typeof v === "string" && v.trim() !== "";
/** 支持直接传计划对象或工作区内 JSON 路径。 */
const read_plan = (input) =>
  typeof input === "string" ? JSON.parse(readFileSync(input, "utf8")) : input;
/** 提取标准错误文本。 */
const err_msg = (e) => (e instanceof Error ? e.message : String(e));
/** 归一化单条 `boundaryNotes`（兼容字符串与 `{ note }` 对象），空值返回空串。 */
const read_note_text = (n) =>
  is_non_empty(n) ? n.trim() : is_record(n) && is_non_empty(n.note) ? n.note.trim() : "";

/** 按 `(file_path, row_number)` 索引工程条目，PDF 严格满足 `row_number === page - 1`。 */
function index_project_items(items, assets) {
  if (!Array.isArray(items))
    throw new Error("Expected project items array from ws.readDataset('items').");
  const index = new Map();
  for (const item of items) {
    if (assets.has(item?.file_path) && Number.isInteger(item.row_number)) {
      index.set(`${item.file_path}\0${item.row_number}`, item);
    }
  }
  return index;
}

/** 去掉导入占位前缀，提取干净文本用于分片边界只读预览。 */
function strip_placeholder(text) {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (/^\[PAGE \d+ - NO TEXT\]$/u.test(trimmed)) return "";
  return trimmed.replace(/^\[PAGE \d+ - DUPLICATED PAGE\]\r?\n?/u, "").trim();
}

/** 计算单资产最优分片：小文档不拆，中长文档铺满 4 并发槽，超长文档按目标页数均分。 */
function split_into_shards(pages, kind) {
  const spec = SHARD_SPEC[kind];
  const count =
    pages.length < spec.min * 2
      ? 1
      : pages.length <= SUBAGENT_SLOTS * spec.max
        ? Math.min(SUBAGENT_SLOTS, Math.floor(pages.length / spec.min))
        : Math.ceil(pages.length / spec.target);
  const base = Math.floor(pages.length / count); // 每片基准页数。
  const extra = pages.length % count; // 多分配 1 页的前置片数。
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

/** 读取源包元数据（`pdf.json` 与 `items.json`），供翻译、复核与改包共用。 */
async function read_package_meta(assetPath, sourceDir) {
  const dir = path.resolve(sourceDir ?? path.join("sources", assetPath));
  const [metaRaw, itemsRaw] = await Promise.all([
    readFile(path.join(dir, "pdf.json"), "utf8"),
    readFile(path.join(dir, "items.json"), "utf8"),
  ]);
  const meta = JSON.parse(metaRaw);
  const records = JSON.parse(itemsRaw);
  if (!is_non_empty(meta?.digest) || !Array.isArray(records) || !records.length) {
    throw new Error(`Invalid PDF generic package: ${dir}`);
  }
  const pageBounds = Object.fromEntries(
    records.map((r) => [r.page, { width: r.width, height: r.height }]),
  ); // `page -> { width, height }`，用于坐标越界校验。
  return {
    asset_path: assetPath,
    source_dir: dir,
    source_pdf: path.join(dir, "source.pdf"),
    digest: meta.digest,
    totalPages: records.length,
    pageBounds,
    records,
  };
}

/** 零渲染读取输出 PDF 每页尺寸与轻量健康信号（替换字符与空白页），不解码像素。 */
async function inspect_output_pdf_pages(pdfPath) {
  const doc = new mupdf.PDFDocument(await readFile(pdfPath));
  try {
    const pages = [];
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

/** 统一解析计划、分片与资产上下文，避免各入口重复校验。 */
function resolve_shard_context(planInput, shardId) {
  const plan = read_plan(planInput);
  if (plan?.kind !== "translate" && plan?.kind !== "review")
    throw new Error(`Invalid PDF plan kind: ${String(plan?.kind)}`);
  const shard = (plan.shards ?? []).find((s) => s.shardId === shardId);
  if (!shard) throw new Error(`Unknown PDF shardId: ${shardId}`);
  const asset = plan.assets?.[shard.asset_path];
  if (!asset) throw new Error(`Missing asset metadata in plan: ${shard.asset_path}`);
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
    const changed = new Set(target.sourcePages); // 发生改动的原稿页码集合。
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
      entry.features.some((f) => VISUAL_REVIEW_FEATURES.has(f)),
    );
  }
  return enrichedPages;
}

/**
 * 为待译 PDF 资产生成子代理翻译分片计划（零渲染秒级完成）。
 * 省略 `target.pages` 默认选取工程快照中 `NONE` 条目；传入 `target.pages` 可精准限定局部翻译、重译或失败补漏。
 */
export async function planTranslate(targetsInput, items) {
  const targets = Array.isArray(targetsInput) ? targetsInput : [targetsInput];
  if (!targets.length) throw new Error("Expected at least one PDF asset target.");
  const assetPaths = new Set(targets.map((t) => t?.asset_path).filter(is_non_empty));
  if (assetPaths.size !== targets.length)
    throw new Error("Each translate target requires a unique non-empty asset_path.");
  const itemByKey = index_project_items(items, assetPaths);

  const assets = {}; // `asset_path -> 资产元数据`，供所有子代理分片共用。
  const rawShards = [];
  let totalPages = 0;

  for (const target of targets) {
    const pkg = await read_package_meta(target.asset_path, target.source_dir);
    assets[pkg.asset_path] = {
      asset_path: pkg.asset_path,
      source_dir: pkg.source_dir,
      source_pdf: pkg.source_pdf,
      digest: pkg.digest,
      totalPages: pkg.totalPages,
      pageBounds: pkg.pageBounds,
    };

    const explicitPages = Array.isArray(target.pages)
      ? new Set(
          target.pages.map((p) => {
            if (!Number.isInteger(p) || p < 1 || p > pkg.totalPages)
              throw new Error(`Invalid page ${String(p)} for ${pkg.asset_path}.`);
            return p;
          }),
        )
      : null;

    const selected = pkg.records.filter((record, row) =>
      explicitPages
        ? explicitPages.has(record.page)
        : itemByKey.get(`${pkg.asset_path}\0${row}`)?.status === "NONE",
    );
    if (!selected.length) continue;

    // 仅对目标页提取轻量位图参考框，零像素解码。
    const imageBoxes = extract_pdf_image_boxes(
      await readFile(pkg.source_pdf),
      selected.map((record) => record.page),
    );

    for (const group of split_into_shards(selected, "translate")) {
      const prevRec = group[0].page > 1 ? pkg.records[group[0].page - 2] : null;
      const nextRec = group.at(-1).page < pkg.totalPages ? pkg.records[group.at(-1).page] : null;
      const prevText = prevRec ? strip_placeholder(prevRec.message) : "";
      const nextText = nextRec ? strip_placeholder(nextRec.message) : "";

      rawShards.push({
        asset_path: pkg.asset_path,
        pageCount: group.length,
        prevPreview: prevText
          ? {
              page: prevRec.page,
              text:
                prevText.length > BOUNDARY_PREVIEW_CHARS
                  ? `…${prevText.slice(-BOUNDARY_PREVIEW_CHARS)}`
                  : prevText,
            }
          : null,
        nextPreview: nextText
          ? {
              page: nextRec.page,
              text:
                nextText.length > BOUNDARY_PREVIEW_CHARS
                  ? `${nextText.slice(0, BOUNDARY_PREVIEW_CHARS)}…`
                  : nextText,
            }
          : null,
        pages: group.map((record) => ({
          page: record.page,
          width: record.width,
          height: record.height,
          label: record.label ?? null,
          omit: record.omit === true,
          background: record.background ?? null,
          notes: record.notes ?? "",
          ...(imageBoxes[record.page]?.length ? { imageBlocks: imageBoxes[record.page] } : {}),
        })),
      });
      totalPages += group.length;
    }
  }

  return { kind: "translate", totalPages, assets, shards: finalize_shards(rawShards) };
}

/**
 * 为写回生成的输出 PDF 创建子代理视觉复核分片计划（零渲染秒级完成）。
 * - 支持直接传入写回目标对象数组，或指向已落盘写回清单 JSON 的路径。
 * - 默认 `mode: "visual"`：借助写回精确页表 `pages` 仅筛选含嵌图/表格/公式/背景/保留原页及健康探针告警页，跳过纯文本流式页；传 `mode: "all"` 可强制全量复核。
 * - 定点复核传 `target.sourcePages`（按 `pages` 精准反算受影响输出页）或旧包传 `target.reviewPages`（显式输出页码）。
 */
export async function planReview(targetsInput, options = {}) {
  const loaded = read_plan(targetsInput);
  const targets = Array.isArray(loaded) ? loaded : [loaded];
  if (!targets.length) throw new Error("Expected at least one rendered PDF target.");

  const defaultMode = options?.mode ?? "visual";
  if (!REVIEW_MODES.has(defaultMode))
    throw new Error(`Invalid PDF review mode: ${String(defaultMode)}`);

  const assetPaths = new Set();
  const assets = {}; // `asset_path -> 资产与输出 PDF 元数据`。
  const rawShards = [];
  let totalPages = 0; // 待视觉复核的总页数。
  let totalOutputPages = 0; // 全部资产输出 PDF 总页数。
  let skippedPureTextPages = 0; // 分级模式下跳过的纯文本流式输出页数。

  for (const target of targets) {
    if (!is_non_empty(target?.asset_path) || assetPaths.has(target.asset_path))
      throw new Error("Each review target requires a unique non-empty asset_path.");
    const pdfInput = target.pdf_path ?? target.path;
    if (!is_non_empty(pdfInput))
      throw new Error(`Review target ${target.asset_path} requires pdf_path (or path).`);
    // 严格校验页表类型，防止误传标量或非数组导致子代理丢失原稿页映射。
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

    const pageMap = Array.isArray(target.pages) && target.pages.length ? target.pages : null;
    const pageMetaByOut = new Map((pageMap ?? []).map((entry) => [entry.outPage, entry])); // `outPage -> 写回页表记录`。
    // 一次汇总输出页的精确映射、视觉特性与零渲染健康告警，供筛选与复核展示共用。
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

    const imageSourcePages = new Set(); // 需透传位图参考坐标的含图原页集合。
    for (const entry of records) {
      if (entry.features.includes("image")) {
        for (const sp of entry.sourcePages) imageSourcePages.add(sp);
      }
    }

    // 仅为含嵌图的待复核原页提取轻量位图参考坐标，减少复核子代理手写 mupdf 探查。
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

    for (const group of split_into_shards(records, "review")) {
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

/** 按行切分超长单页文本，极端单行超限时按码点切分，保证不截断多字节字符。 */
function split_text_chunks(text, maxBytes) {
  const chunks = [];
  let current = "";
  let currentBytes = 0;

  /** 追加片段，超出上限时先切出当前块。 */
  const push = (piece, sep) => {
    const pieceBytes = Buffer.byteLength(piece);
    const sepBytes = Buffer.byteLength(sep);
    if (current && currentBytes + sepBytes + pieceBytes > maxBytes) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current = current ? current + sep + piece : piece;
    currentBytes = current === piece ? pieceBytes : currentBytes + sepBytes + pieceBytes;
  };

  for (const line of text.split("\n")) {
    if (Buffer.byteLength(line) <= maxBytes) {
      push(line, "\n");
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    for (const char of line) push(char, "");
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 将分片页列表按图数上限和 `14 KiB` 字节上限切成图文批次；超长单页续块显式提示待末批读完再写。 */
function build_batches(entries, maxPages) {
  const batches = [];
  const start = () => {
    const batch = { pages: [], compactText: "", bytes: 0 };
    batches.push(batch);
    return batch;
  };
  const chunkLimit = BATCH_TEXT_MAX_BYTES - Buffer.byteLength(CONTINUATION_NOTE); // 预留续文提示字节空间。

  for (const entry of entries) {
    const textBytes = Buffer.byteLength(entry.text);
    let batch = batches.at(-1);
    // 续文批次 `pages` 为空，新页面到来时始终另起新批以免与无图续块混装。
    if (
      !batch?.pages.length ||
      batch.pages.length >= maxPages ||
      batch.bytes + 1 + textBytes > BATCH_TEXT_MAX_BYTES
    ) {
      batch = start();
    }
    batch.pages.push(entry.pageNum);
    if (textBytes <= BATCH_TEXT_MAX_BYTES) {
      batch.compactText += (batch.compactText ? "\n" : "") + entry.text;
      batch.bytes = Buffer.byteLength(batch.compactText);
      continue;
    }
    const chunks = split_text_chunks(entry.text, chunkLimit);
    for (const [idx, chunk] of chunks.entries()) {
      if (idx > 0) batch = start();
      batch.compactText = idx < chunks.length - 1 ? chunk + CONTINUATION_NOTE : chunk;
      batch.bytes = Buffer.byteLength(batch.compactText);
    }
  }
  return batches;
}

/** 构造单页翻译文本块（附尺寸、位图参考坐标与工程条目原文）。 */
function format_translate_page(page, index, total, asset, item, shard) {
  const isNoText = /^\[PAGE \d+ - NO TEXT\]$/u.test((item?.src ?? "").trim());
  const flags = [
    `${Math.round(page.width)}x${Math.round(page.height)}pt`,
    item?.status ?? "UNBOUND",
  ];
  if (page.label) flags.push(`label=${page.label}`);
  if (isNoText) flags.push("NO_TEXT");
  if (page.omit) flags.push("omit=true");
  if (page.background) {
    const b = page.background;
    flags.push(`bg=p${b.page}:${b.x},${b.y},${b.width},${b.height}`);
  }
  const lines = [
    `=== [${index + 1}/${total}] ${asset.asset_path} | page=${page.page} | #${item?.item_id ?? "?"} [${flags.join("|")}] ===`,
  ];
  if (index === 0 && shard.prevPreview) {
    lines.push(
      `[上片尾页只读参考 - 勿输出] p.${shard.prevPreview.page}: ${shard.prevPreview.text.replace(/\s+/gu, " ")}`,
    );
  }
  if (page.imageBlocks?.length) {
    lines.push(
      `imageBlocks(x,y,w,h): ${page.imageBlocks.map((b) => `${b.x},${b.y},${b.width},${b.height}`).join(" ; ")}`,
    );
  }
  if (page.notes) lines.push(`notes: ${page.notes}`);
  if (is_non_empty(item?.dst)) {
    lines.push(
      `existing_dst(${item.dst.length}c): ${item.dst.replace(/\s+/gu, " ").slice(0, 120)}`,
    );
  }
  lines.push(isNoText ? "(无内嵌文字，请严格按原页图像转写并翻译)" : (item?.src ?? ""));
  if (index === total - 1 && shard.nextPreview) {
    lines.push(
      `[下片首页只读参考 - 勿输出] p.${shard.nextPreview.page}: ${shard.nextPreview.text.replace(/\s+/gu, " ")}`,
    );
  }
  return lines.join("\n");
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

/**
 * 子代理按批次读取分片并仅懒渲染本批 PNG（矢量自动拉满 `1600 px`），超末批返回 `null`。
 * 4 个子代理在独立进程并行渲染各自批次，避免主代理整本渲染超时。
 */
export async function loadBatch(planInput, shardId, batchIndex, items, outDir) {
  const { plan, shard, asset } = resolve_shard_context(planInput, shardId);
  if (!Number.isInteger(batchIndex) || batchIndex < 0)
    throw new Error(`Invalid batchIndex: ${String(batchIndex)}`);

  const itemByKey = index_project_items(items, new Set([shard.asset_path]));
  let unboundEntries = 0; // 未匹配到工程快照条目的页计数。

  const formatted =
    plan.kind === "translate"
      ? shard.pages.map((page, idx) => {
          const item = itemByKey.get(`${shard.asset_path}\0${page.page - 1}`);
          if (!item) unboundEntries++;
          return {
            pageNum: page.page,
            text: format_translate_page(page, idx, shard.pages.length, asset, item, shard),
          };
        })
      : shard.pages.map((page, idx) => {
          for (const srcPage of page.sourcePages) {
            if (!itemByKey.has(`${shard.asset_path}\0${srcPage - 1}`)) unboundEntries++;
          }
          return {
            pageNum: page.outPage,
            text: format_review_page(page, idx, shard.pages.length, asset, itemByKey),
          };
        });

  const batches = build_batches(formatted, BATCH_MAX_PAGES[plan.kind]);
  if (batchIndex >= batches.length) return null;

  const batch = batches[batchIndex];
  let imageFiles = []; // 本批渲染出的 PNG 绝对路径列表；超长单页续文批为空数组。
  if (batch.pages.length > 0) {
    const targetOutDir = path.resolve(outDir);
    await mkdir(targetOutDir, { recursive: true });
    const pdfSource = plan.kind === "translate" ? asset.source_pdf : asset.pdf_path;
    const prefix = plan.kind === "translate" ? "src" : "out";
    // 省略 `scale`，自动按 `1600 px` 最大看图边长矢量渲染。
    const pngs = render_pdf_pages(
      await readFile(pdfSource),
      batch.pages.map((page) => ({ page })),
    );
    imageFiles = await Promise.all(
      batch.pages.map(async (page, idx) => {
        const file = path.join(
          targetOutDir,
          `${shardId}-${prefix}-p${String(page).padStart(4, "0")}.png`,
        );
        await writeFile(file, pngs[idx]);
        return file;
      }),
    );
  }

  const header =
    plan.kind === "translate"
      ? `digest=${asset.digest} | sourcePdf=${asset.source_pdf} | batch=${batchIndex + 1}/${batches.length}\n`
      : `digest=${asset.digest} | sourcePdf=${asset.source_pdf} | outputPdf=${asset.pdf_path} | batch=${batchIndex + 1}/${batches.length}\n`;

  return {
    kind: plan.kind,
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

/** 校验并归一化单条 `pageConfig`（`omit` / `background`）。 */
function normalize_page_config(config, asset, allowedPages, label) {
  if (!is_record(config) || !Number.isInteger(config.page))
    throw new Error(`${label}: pageConfig requires integer page.`);
  if (allowedPages && !allowedPages.has(config.page))
    throw new Error(`${label}: pageConfig page ${config.page} is outside shard.`);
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

/** 校验可选数组字段：缺省返回 `null`，非数组直接报错。 */
function require_optional_array(value, field) {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  return value;
}

/** 校验非空译稿 Markdown 合法性，并拦截误抄防冲突占位标识。 */
function validate_dst_markdown(dst, page, asset) {
  if (PLACEHOLDER_PATTERN.test(dst)) {
    throw new Error(
      `PDF page ${page}: dst must not contain placeholder marker ([PAGE N - NO TEXT] or [PAGE N - DUPLICATED PAGE]).`,
    );
  }
  validate_pdf_page_markdown(dst, { page, digest: asset.digest, pageBounds: asset.pageBounds });
}

/**
 * 子代理逐批写盘入口：先离线校验全部语法、KaTeX 公式、`pdf-image:` 边界与四态契约，
 * 任一不合法立刻抛出精确错误且不写脏行；全部通过后原子追加 1 行 JSONL。
 */
export async function writeBatch(planInput, shardId, outFile, record) {
  const { plan, shard, asset } = resolve_shard_context(planInput, shardId);
  if (!is_record(record)) throw new Error("Batch record must be a JSON object.");
  const normalized = { asset_path: shard.asset_path, shardId };
  const processedPages = new Set(); // 本批标为 `PROCESSED` 的原稿页，用于拦截同批 `omit=true` 冲突。
  let allowedConfigPages = null;

  if (plan.kind === "translate") {
    allowedConfigPages = new Set(shard.pages.map((p) => p.page));
    if (!Array.isArray(record.entries) || !record.entries.length)
      throw new Error("Translate batch record requires a non-empty entries array.");
    const seen = new Set();
    const entries = [];
    for (const entry of record.entries) {
      if (!is_record(entry) || !Number.isInteger(entry.page) || !allowedConfigPages.has(entry.page))
        throw new Error(`Invalid or out-of-shard page in entries: ${String(entry?.page)}`);
      if (seen.has(entry.page))
        throw new Error(`Duplicate page ${entry.page} in translate batch entries.`);
      seen.add(entry.page);
      if (!VALID_STATUSES.has(entry.status))
        throw new Error(`Page ${entry.page}: invalid status ${String(entry.status)}.`);
      const clean = { page: entry.page, status: entry.status };
      if (entry.status === "PROCESSED") {
        if (typeof entry.dst !== "string")
          throw new Error(
            `Page ${entry.page}: PROCESSED entry requires string dst ("" for merged takeover).`,
          );
        validate_dst_markdown(entry.dst, entry.page, asset);
        clean.dst = entry.dst;
        processedPages.add(entry.page);
      } else if (entry.dst !== undefined && entry.dst !== "") {
        throw new Error(`Page ${entry.page}: ${entry.status} entry must not carry non-empty dst.`);
      }
      entries.push(clean);
    }
    normalized.entries = entries;

    const rawNotes = require_optional_array(record.boundaryNotes, "boundaryNotes");
    if (rawNotes) {
      const notes = rawNotes.map(read_note_text).filter(Boolean);
      if (notes.length) normalized.boundaryNotes = notes;
    }
  } else {
    const allowedOutPages = new Set(shard.pages.map((p) => p.outPage));
    if (!Array.isArray(record.reviewedPages) || !record.reviewedPages.length)
      throw new Error("Review batch record requires a non-empty reviewedPages array.");
    for (const outPage of record.reviewedPages) {
      if (!Number.isInteger(outPage) || !allowedOutPages.has(outPage))
        throw new Error(`Invalid or out-of-shard outPage in reviewedPages: ${String(outPage)}`);
    }
    normalized.reviewedPages = [...new Set(record.reviewedPages)];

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
        if (u.status !== undefined && !VALID_STATUSES.has(u.status))
          throw new Error(`itemUpdate invalid status: ${String(u.status)}`);
        if ((u.status === "EXCLUDED" || u.status === "NONE") && u.dst !== undefined && u.dst !== "")
          throw new Error(`itemUpdate ${u.status} must not carry non-empty dst.`);
        if (typeof u.dst === "string")
          validate_dst_markdown(u.dst, u.page ?? `item#${u.item_id}`, asset);
        else if (u.dst !== undefined) throw new Error("itemUpdate dst must be a string.");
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

    const rawMinors = require_optional_array(record.acceptedMinor, "acceptedMinor");
    if (rawMinors) {
      const minors = rawMinors.filter(is_non_empty).map((s) => s.trim());
      if (minors.length) normalized.acceptedMinor = minors;
    }
  }

  // 翻译与复核共用 `pageConfigs` 与 `unresolved` 校验逻辑。
  const rawConfigs = require_optional_array(record.pageConfigs, "pageConfigs");
  if (rawConfigs) {
    const configs = rawConfigs.map((cfg) =>
      normalize_page_config(cfg, asset, allowedConfigPages, plan.kind),
    );
    for (const cfg of configs) {
      if (cfg.omit === true && processedPages.has(cfg.page))
        throw new Error(`Page ${cfg.page}: omit=true conflicts with status=PROCESSED.`);
    }
    if (configs.length) normalized.pageConfigs = configs;
  }

  const rawUnresolved = require_optional_array(record.unresolved, "unresolved");
  if (rawUnresolved) {
    const list = rawUnresolved.map((u) => {
      if (!is_record(u) || !is_non_empty(u.issue))
        throw new Error(`Invalid ${plan.kind} unresolved item: ${JSON.stringify(u)}`);
      if (plan.kind === "translate") {
        if (!Number.isInteger(u.page) || !allowedConfigPages.has(u.page))
          throw new Error(`Invalid translate unresolved item: ${JSON.stringify(u)}`);
        return { page: u.page, issue: u.issue.trim() };
      }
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
  return {
    ok: true,
    file: targetFile,
    count: plan.kind === "translate" ? normalized.entries.length : normalized.reviewedPages.length,
  };
}

/** 提取子代理结果文件简短来源标识（取专属目录名，回退文件名）。 */
function result_source(filePath) {
  const dir = path.basename(path.dirname(filePath));
  return dir && dir !== "pdf" && dir !== "work" ? dir : path.basename(filePath);
}

/** 扫描同一资产相邻非空译稿原页的跨页断句与残留续句符号线索，交主代理在提交前一次性纯文本缝合。 */
function detect_cross_page_breaks(plan, itemByKey, updatesById) {
  const breaks = []; // 疑似未闭合跨页断句清单。
  for (const [assetPath, asset] of Object.entries(plan.assets ?? {})) {
    const total = asset?.totalPages ?? 0;
    /** 合并工程原快照与本轮待提交译文，读取原页生效中的非空译稿。 */
    const effective = (pageNum) => {
      const item = itemByKey.get(`${assetPath}\0${pageNum - 1}`);
      if (!item) return null;
      const patch = updatesById.get(item.item_id)?.update;
      const status = patch?.status ?? item.status;
      const dst = patch?.dst !== undefined ? patch.dst : item.dst;
      if (status !== "PROCESSED" || typeof dst !== "string" || !dst.trim()) return null;
      return { page: pageNum, item_id: item.item_id, dst };
    };
    for (let p = 1; p < total; p++) {
      const cur = effective(p);
      const nxt = effective(p + 1);
      if (!cur || !nxt) continue;
      const curLines = cur.dst
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean);
      const nxtLines = nxt.dst
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean);
      if (!curLines.length || !nxtLines.length) continue;
      const lastLine = curLines.at(-1);
      const firstLine = nxtLines[0];
      if (BLOCK_START_PATTERN.test(firstLine) || BLOCK_END_PATTERN.test(lastLine)) continue;
      const lastChar = [...lastLine].at(-1);
      const unclosedEnd = lastChar !== undefined && !SENTENCE_END_CHARS.has(lastChar);
      const contStart = CONTINUATION_START_PATTERN.test(firstLine);
      if (unclosedEnd || contStart) {
        breaks.push({
          asset_path: assetPath,
          prevPage: cur.page,
          nextPage: nxt.page,
          prevTail: lastLine.slice(-24),
          nextHead: firstLine.slice(0, 24),
        });
      }
    }
  }
  return breaks;
}

/**
 * 汇总全部已落盘 JSONL（兼容部分失败分片已完成的前序批次与同文件内后行跨批修订），
 * 核验覆盖率与跨文件冲突，直接输出已绑定最新 `fp` 的可提交 `itemUpdates` 与 `pageConfigsByAsset`。
 */
export function mergeResults(planInput, resultFiles, items) {
  const plan = read_plan(planInput);
  if (plan?.kind !== "translate" && plan?.kind !== "review")
    throw new Error(`Invalid PDF plan kind: ${String(plan?.kind)}`);
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths.");

  const assetPaths = new Set(Object.keys(plan.assets ?? {}));
  const itemByKey = index_project_items(items, assetPaths);
  const itemById = new Map(
    items
      .filter((i) => assetPaths.has(i?.file_path) && Number.isInteger(i.item_id))
      .map((i) => [i.item_id, i]),
  ); // `item_id -> item`，供复核按 `item_id` 定位。

  const expectedMap = new Map(); // `asset\0page(or outPage) -> 计划预期覆盖项`。
  for (const shard of plan.shards ?? []) {
    for (const p of shard.pages) {
      expectedMap.set(
        `${shard.asset_path}\0${plan.kind === "translate" ? p.page : p.outPage}`,
        plan.kind === "translate"
          ? { asset_path: shard.asset_path, page: p.page }
          : { asset_path: shard.asset_path, outPage: p.outPage, sourcePages: p.sourcePages },
      );
    }
  }

  const coveredKeys = new Set(); // 已实际落盘覆盖的页键集合。
  const updatesById = new Map(); // `item_id -> { update, source, filePath }`。
  const itemConflicts = []; // 不同结果文件对同一条目产出异值修改的冲突列表。
  const configByPage = new Map(); // `asset\0page -> 合并后的包配置`。
  const boundaryNotes = []; // 跨分片边界衔接提示汇总。
  const acceptedMinor = []; // 视觉复核放行的轻微瑕疵说明汇总。
  const unresolved = []; // 待主代理仲裁或记入交付说明的未决项。
  const issues = []; // 文件破损、校验失败或跨行冲突等阻断问题。

  /** 写入待提交条目更新：同文件后行允许覆盖先行，跨文件异值记入冲突。 */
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
      /** 记录附带文件与行号的结构问题。 */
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

      if (plan.kind === "translate") {
        for (const entry of Array.isArray(data.entries) ? data.entries : []) {
          const key = `${assetPath}\0${entry?.page}`;
          if (!expectedMap.has(key)) {
            push_issue("unexpected_page", { asset_path: assetPath, page: entry?.page });
            continue;
          }
          const item = itemByKey.get(`${assetPath}\0${entry.page - 1}`);
          if (!item) {
            push_issue("unbound_item", { asset_path: assetPath, page: entry.page });
            continue;
          }
          if (!VALID_STATUSES.has(entry?.status)) {
            push_issue("invalid_status", {
              asset_path: assetPath,
              page: entry.page,
              status: entry?.status,
            });
            continue;
          }
          if (entry.status === "PROCESSED") {
            try {
              validate_dst_markdown(entry.dst, entry.page, asset);
            } catch (error) {
              push_issue("invalid_markdown", {
                asset_path: assetPath,
                page: entry.page,
                detail: err_msg(error),
              });
              continue;
            }
          } else if (entry.dst !== undefined && entry.dst !== "") {
            push_issue("invalid_dst", {
              asset_path: assetPath,
              page: entry.page,
              status: entry.status,
            });
            continue;
          }
          coveredKeys.add(key);
          if (entry.status === "NONE") {
            // 同文件后行撤回为 `NONE` 时，同步清除该文件先前写入的更新残留。
            if (updatesById.get(item.item_id)?.filePath === filePath) {
              updatesById.delete(item.item_id);
            }
          } else {
            record_update(
              item,
              entry.status === "PROCESSED"
                ? { status: "PROCESSED", dst: entry.dst }
                : { status: "EXCLUDED" },
              source,
              filePath,
            );
          }
        }
        for (const note of Array.isArray(data.boundaryNotes) ? data.boundaryNotes : []) {
          const text = read_note_text(note);
          if (text) boundaryNotes.push({ asset_path: assetPath, source, note: text });
        }
      } else {
        for (const outPage of Array.isArray(data.reviewedPages) ? data.reviewedPages : []) {
          const key = `${assetPath}\0${outPage}`;
          if (expectedMap.has(key)) coveredKeys.add(key);
          else push_issue("unexpected_out_page", { asset_path: assetPath, outPage });
        }
        for (const u of Array.isArray(data.itemUpdates) ? data.itemUpdates : []) {
          const item =
            u.item_id !== undefined
              ? itemById.get(u.item_id)
              : itemByKey.get(`${assetPath}\0${u.page - 1}`);
          if (!item || item.file_path !== assetPath) {
            push_issue("unbound_item", { asset_path: assetPath, update: u });
            continue;
          }
          const pageNum = item.row_number + 1;
          if (typeof u.dst === "string") {
            try {
              validate_dst_markdown(u.dst, pageNum, asset);
            } catch (error) {
              push_issue("invalid_markdown", {
                asset_path: assetPath,
                page: pageNum,
                detail: err_msg(error),
              });
              continue;
            }
          }
          record_update(item, u, source, filePath);
        }
        for (const minor of Array.isArray(data.acceptedMinor) ? data.acceptedMinor : []) {
          if (is_non_empty(minor)) acceptedMinor.push(`[${assetPath}] ${minor.trim()}`);
        }
      }

      for (const cfg of Array.isArray(data.pageConfigs) ? data.pageConfigs : []) {
        try {
          const clean = normalize_page_config(cfg, asset, null, "merge");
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

  // `omit: true` 联动校验与补齐 `EXCLUDED`，拦截跨行 `omit=true` 与 `PROCESSED` 矛盾。
  const pageConfigsByAsset = {};
  for (const cfg of configByPage.values()) {
    const { asset_path, ...rest } = cfg;
    (pageConfigsByAsset[asset_path] ??= []).push(rest);
    if (rest.omit === true) {
      const item = itemByKey.get(`${asset_path}\0${rest.page - 1}`);
      if (!item) continue;
      const existing = updatesById.get(item.item_id);
      if (existing?.update.status === "PROCESSED") {
        issues.push({
          reason: "omit_status_conflict",
          asset_path,
          page: rest.page,
          item_id: item.item_id,
        });
      } else if (!existing && item.status !== "EXCLUDED") {
        record_update(item, { status: "EXCLUDED" }, "omit-sync", "__omit_sync__");
      }
    }
  }
  for (const list of Object.values(pageConfigsByAsset)) list.sort((a, b) => a.page - b.page);

  const conflictedIds = new Set(itemConflicts.map((c) => c.item_id));
  const itemUpdates = [...updatesById.entries()]
    .filter(([id]) => !conflictedIds.has(id))
    .map(([, record]) => record.update);

  const missingPages = [];
  for (const [key, entry] of expectedMap.entries()) {
    if (coveredKeys.has(key)) continue;
    missingPages.push(
      plan.kind === "translate"
        ? {
            ...entry,
            item_id: itemByKey.get(`${entry.asset_path}\0${entry.page - 1}`)?.item_id ?? null,
          }
        : entry,
    );
  }

  const crossPageBreaks =
    plan.kind === "translate" ? detect_cross_page_breaks(plan, itemByKey, updatesById) : [];

  return {
    kind: plan.kind,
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
      boundaryNotes: boundaryNotes.length,
      ...(plan.kind === "translate" ? { crossPageBreaks: crossPageBreaks.length } : {}),
      unresolved: unresolved.length,
      issues: issues.length,
    },
    missingPages,
    itemConflicts,
    issues,
    itemUpdates,
    pageConfigsByAsset,
    boundaryNotes,
    ...(plan.kind === "translate" ? { crossPageBreaks } : {}),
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
  const resolvedSource = path.resolve(sourceDir);
  const items = read_generic_items(
    JSON.parse(await readFile(path.join(resolvedSource, "items.json"), "utf8")),
  );
  const pageBounds = Object.fromEntries(
    items.map((r) => [r.page, { width: r.width, height: r.height }]),
  );
  const updatedPages = []; // 记录实际更新的页码供回执核对。
  const nextItems = items.map((record) => ({ ...record }));

  const pseudoAsset = { totalPages: nextItems.length, pageBounds }; // 复用 `normalize_page_config` 校验契约。
  for (const cfg of configs) {
    const clean = normalize_page_config(cfg, pseudoAsset, null, "applyPageConfigs");
    const target = nextItems[clean.page - 1];
    if (target.page !== clean.page)
      throw new Error(`Package items.json page mismatch at row ${clean.page - 1}.`);
    if (clean.omit !== undefined) target.omit = clean.omit;
    if (clean.background !== undefined) target.background = clean.background;
    updatedPages.push(clean.page);
  }

  const targetOutput = path.resolve(outputPath);
  await mkdir(path.dirname(targetOutput), { recursive: true });
  const tempDir = await mkdtemp(path.join(path.dirname(targetOutput), ".pdf-repack-")); // 临时副本目录，封包后清理。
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
