import { readFileSync } from "node:fs";
import path from "node:path";
import { IMAGE_TEXT_RULES } from "@lg/image";
import {
  REGION_STYLE_KEYS,
  index_project_items,
  is_non_empty_string,
  is_record,
} from "./pages.mjs";

const SHARD_TARGET_PAGES = 10; // 每组目标页数。
const SHARD_MAX_PAGES = 15; // 单组页数上限；超出时资产内均分，相邻合并也不超过该值。
const SHARD_MIN_PAGES = 5; // 低于该页数视为过碎残片，不单独成组（整批不足该页数除外）。
const QA_BATCH_MAX_IMAGES = 3; // 每批最多并发查看 3 张 QA 预览图，降低高密页与跨页的视觉漏检。
const BATCH_TEXT_MAX_BYTES = 14 * 1024; // 留足余量低于 `workspace_run` 16 KiB stdout 截断上限。

const PAGE_FONT_QUARTILE = 0.75; // 用同页上四分位识别多处文字同时缩小的情况。
const SMALL_FONT_THRESHOLD = 12; // 渲染报告统计与新增低字号对比门槛。
const EXTREME_SMALL_FONT_THRESHOLD = 8; // 绝对极低字号硬门槛，无论首轮是否存在都触发客观复核。
const RELATIVE_SMALL_FONT_RATIO = 0.45; // 相对同页常规字号上四分位或原图字号的骤降比例门槛。
const RELATIVE_SMALL_FONT_MAX = 14; // 相对同页常规字号骤降的字号上限，过滤大标题旁正常正文。
const SOURCE_SMALL_FONT_MAX = 16; // 实绘字号不高于此值时，检查它相对原稿的缩小幅度。
const RELATIVE_SMALL_FONT_MIN_PEERS = 3; // 同页至少具备该数量已译绘字区时才计算同页基准。
const LARGE_SOURCE_FONT_RATIO = 3.0; // 只为明显大于正文的无框字附注倍率，减少普通标题误报。
const GRID_POSITIONS = [
  ["左上", "中上", "右上"],
  ["左中", "中央", "右中"],
  ["左下", "中下", "右下"],
]; // 按外接框中心标注区域在原图中的方位。

const QA_REPAIR_ACTIONS = new Set(["editRegions", "setStyles"]); // QA 允许记录的全部轻量改包动作，参数统一为对象数组。

/** 计划与报告均可直接传对象，或传工作区内已保存的 JSON 路径。 */
const read_json = (input) =>
  typeof input === "string" ? JSON.parse(readFileSync(input, "utf8")) : input;

/** 构造资产与页编号的复合键，使用 NUL 分隔避免与路径字符冲突。 */
const page_key = (assetPath, pageId) => `${assetPath}\0${pageId}`;

/** 将连续页序列均分为 `count` 组，前 `pages.length % count` 组多 1 页，避免切出孤儿尾页。 */
function split_pages_evenly(pages, count) {
  const size = Math.floor(pages.length / count); // 每组基准页数。
  const extra = pages.length % count; // 需多分配 1 页的前置组数。
  const groups = [];
  for (let i = 0, offset = 0; i < count; i++) {
    const length = size + (i < extra ? 1 : 0);
    groups.push(pages.slice(offset, offset + length));
    offset += length;
  }
  return groups;
}

/** 统一从 `planQa` 产物读取全部非空分片。 */
function read_plan_shards(plan) {
  const shards = Array.isArray(plan?.shards) && plan.shards.length ? plan.shards : null; // 非空分片列表。
  if (!shards || shards.some((s) => !Array.isArray(s?.pages) || !s.pages.length)) {
    throw new Error("Invalid QA plan: expected non-empty shards");
  }
  return shards;
}

/** 从首轮计划或渲染报告读取页面列表；仅看图时需要从 `qa_path` 解析绝对预览路径。 */
function read_report_pages(input, requireQa = false) {
  const data = read_json(input);
  if (!requireQa && Array.isArray(data?.shards))
    return read_plan_shards(data).flatMap((s) => s.pages);
  const targets = Array.isArray(data) ? data : [data]; // 统一归一化为目标数组。
  const pages = []; // 汇总后的标准化页面列表。
  for (const target of targets) {
    const reportPath = target?.report?.path;
    if (requireQa && (!is_non_empty_string(target?.qa_path) || !is_non_empty_string(reportPath))) {
      throw new Error(
        "Each QA target requires qa_path and report.path from render({ mode: 'qa' })",
      );
    }
    const report = read_json(reportPath ?? target);
    if (!is_non_empty_string(report?.asset_path) || !Array.isArray(report.files)) {
      throw new Error(`Invalid image report: ${reportPath ?? target}`);
    }
    for (const file of report.files) {
      const qaFiles = requireQa
        ? (file.qaFiles ?? []).map((rel) => path.resolve(target.qa_path, rel))
        : []; // 看图模式下的绝对 QA 预览图路径列表。
      if (requireQa && !qaFiles.length) {
        throw new Error(`Missing QA preview path in report for page: ${file.pageId}`);
      }
      pages.push({
        asset_path: report.asset_path,
        pageId: file.pageId,
        path: file.path,
        width: file.width,
        height: file.height,
        ...(requireQa && { qaFiles }),
        entries: file.entries ?? [],
      });
    }
  }
  if (!pages.length) throw new Error("Expected at least one rendered page");
  return pages;
}

/** 判断单条报告区域记录是否处于低字号状态（`<= 12`）。 */
export function is_small_font_entry(entry) {
  return (
    entry?.output === "translated" &&
    typeof entry.fontSize === "number" &&
    entry.fontSize <= SMALL_FONT_THRESHOLD
  );
}

/** 统计实际绘字的区域。仅消字、保留原图和失败回退的区域不参与同页字号比较。 */
export function page_font_stats(entries) {
  const painted = entries.filter(
    (entry) => entry.output === "translated" && typeof entry.fontSize === "number",
  );
  // 大字倍率用下中位数，避免少数标题抬高基准。整页未绘字时至少要有两个原字号作比较。
  const sizes = painted.length
    ? painted.map((entry) => entry.fontSize)
    : entries.map((entry) => entry.sourceFontSize).filter((size) => typeof size === "number");
  sizes.sort((a, b) => a - b);
  const reference =
    painted.length || sizes.length >= 2 ? sizes[Math.floor((sizes.length - 1) / 2)] : null;
  const upperQuartile =
    painted.length >= RELATIVE_SMALL_FONT_MIN_PEERS
      ? sizes[Math.floor((sizes.length - 1) * PAGE_FONT_QUARTILE)]
      : null;
  const extremeIds = new Set();
  for (const { regionId, fontSize, sourceFontSize } of painted) {
    const dropFromPeers =
      upperQuartile !== null &&
      fontSize <= RELATIVE_SMALL_FONT_MAX &&
      fontSize < upperQuartile * RELATIVE_SMALL_FONT_RATIO;
    const dropFromSource =
      typeof sourceFontSize === "number" &&
      fontSize <= SOURCE_SMALL_FONT_MAX &&
      fontSize < sourceFontSize * RELATIVE_SMALL_FONT_RATIO;
    if (fontSize <= EXTREME_SMALL_FONT_THRESHOLD || dropFromPeers || dropFromSource) {
      extremeIds.add(regionId);
    }
  }

  return { extremeIds, reference };
}

/**
 * 从渲染报告生成子代理 QA 分片计划：
 * - 按连续资产聚合，超过 `SHARD_MAX_PAGES` 的资产按约 10 页/组在资产内均分；
 * - 合并相邻小组并消除低于 `SHARD_MIN_PAGES` 的过碎残片，大组优先启动以缩短并发长尾。
 */
export function planQa(targets) {
  const pages = read_report_pages(targets, true); // 全部待检页面。
  const totalImages = pages.reduce((sum, page) => sum + page.qaFiles.length, 0); // 全部预览图切片总数。

  const assets = []; // 按连续 `asset_path` 聚合的资产页组。
  for (const page of pages) {
    const last = assets.at(-1);
    if (last && last[0].asset_path === page.asset_path) last.push(page);
    else assets.push([page]);
  }
  const initial = assets.flatMap((group) =>
    group.length <= SHARD_MAX_PAGES
      ? [group]
      : split_pages_evenly(group, Math.max(2, Math.round(group.length / SHARD_TARGET_PAGES))),
  ); // 资产内均分后的初始分块。

  // 合并相邻小组；若超上限且任一侧为过碎残片则一分为二（总长必在 16~19，均分为 8~10）。
  const blocks = []; // 归并后的最终页组列表。
  for (const group of initial) {
    const prev = blocks.at(-1);
    if (prev && prev.length + group.length <= SHARD_MAX_PAGES) {
      prev.push(...group);
    } else if (prev && (prev.length < SHARD_MIN_PAGES || group.length < SHARD_MIN_PAGES)) {
      blocks.splice(-1, 1, ...split_pages_evenly([...prev, ...group], 2));
    } else {
      blocks.push(group);
    }
  }

  // 按页数稳定降序编号，大组优先占用并发槽。
  const shards = blocks
    .sort((a, b) => b.length - a.length)
    .map((group, index) => ({
      shardId: `s${index + 1}`,
      pageCount: group.length,
      imageCount: group.reduce((sum, page) => sum + page.qaFiles.length, 0),
      assets: [...new Set(group.map((page) => page.asset_path))],
      pages: group,
    }));

  return {
    totalPages: pages.length,
    totalImages,
    shards,
  };
}

/** 将区域外接框中心映射为九宫格中文方位，便于对照左图定位。 */
function box_grid_position(box, width, height) {
  if (!Array.isArray(box) || box.length !== 4 || !(width > 0) || !(height > 0)) return null;
  const cx = (box[0] + box[2] * 0.5) / width; // 区域中心水平归一化坐标。
  const cy = (box[1] + box[3] * 0.5) / height; // 区域中心垂直归一化坐标。
  const col = cx < 1 / 3 ? 0 : cx < 2 / 3 ? 1 : 2;
  const row = cy < 1 / 3 ? 0 : cy < 2 / 3 ? 1 : 2;
  return GRID_POSITIONS[row][col];
}

/** 单行保留页号、状态、方位、无框原字号与硬告警，便于对照图片精准定位。 */
function page_text(page, index, total) {
  const { extremeIds, reference } = page_font_stats(page.entries);
  const sliceNote = page.qaFiles.length > 1 ? ` | slices=${page.qaFiles.length}` : "";
  const lines = [
    `=== [${index + 1}/${total}] ${page.path} | asset=${page.asset_path} | pageId=${page.pageId}${sliceNote} ===`,
  ];
  for (const entry of page.entries) {
    const flags = [entry.kind, entry.status ?? "UNBOUND", entry.output];
    const pos = box_grid_position(entry.box, page.width, page.height);
    if (pos) flags.push(pos);
    if (entry.fontSize !== undefined) flags.push(`fs=${entry.fontSize}`);
    if (entry.kind === "block" && typeof entry.sourceFontSize === "number") {
      const ratio = reference ? entry.sourceFontSize / reference : 0;
      flags.push(
        ratio >= LARGE_SOURCE_FONT_RATIO
          ? `srcFs=${entry.sourceFontSize}(${ratio.toFixed(1)}x)`
          : `srcFs=${entry.sourceFontSize}`,
      );
    }
    if (extremeIds.has(entry.regionId)) flags.push("EXTREME_SMALL");
    if (entry.reason) flags.push(`ERR=${entry.reason}`);
    lines.push(
      `  #${entry.item_id ?? "?"} ${entry.regionId} [${flags.join("|")}] src=${JSON.stringify(entry.src)} => dst=${JSON.stringify(entry.dst)}`,
    );
  }
  return lines.join("\n");
}

/** 按字节上限切分超长单页文本：优先在行尾断开避免腰斩条目，仅单行超限时按码点切分。 */
function split_text_chunks(text, maxBytes) {
  const chunks = []; // 切分后的文本块列表。
  let current = ""; // 当前正在累积的文本块。
  let currentBytes = 0; // 当前文本块的 UTF-8 字节数。

  /** 追加片段，超出上限时先切出当前块。 */
  const push_piece = (piece, separator) => {
    const pieceBytes = Buffer.byteLength(piece);
    const sepBytes = Buffer.byteLength(separator);
    if (current && currentBytes + sepBytes + pieceBytes > maxBytes) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    if (current) {
      current += separator + piece;
      currentBytes += sepBytes + pieceBytes;
    } else {
      current = piece;
      currentBytes = pieceBytes;
    }
  };

  for (const line of text.split("\n")) {
    if (Buffer.byteLength(line) <= maxBytes) {
      push_piece(line, "\n");
      continue;
    }
    // 极端单行超限时退回按 Unicode 码点切分，保证不截断多字节字符。
    if (current) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    for (const char of line) push_piece(char, "");
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 将分片页面切成图文同步批次：控图数密度（<= 3 张）且文本 <= 14 KiB。 */
function build_qa_batches(pages) {
  const batches = []; // 按消费顺序排列的图文批次列表。

  /** 续图和续文也占用独立批次，调用方按数组顺序消费。 */
  function start_batch() {
    const batch = {
      index: batches.length + 1,
      pageCount: 0,
      imageCount: 0,
      imageFiles: [],
      compactText: "",
    };
    batches.push(batch);
    return batch;
  }

  for (const [index, page] of pages.entries()) {
    const text = page_text(page, index, pages.length);
    const textBytes = Buffer.byteLength(text);
    const files = page.qaFiles;

    let batch = batches.at(-1);
    if (
      !batch?.pageCount ||
      batch.imageCount + files.length > QA_BATCH_MAX_IMAGES ||
      Buffer.byteLength(batch.compactText) + 1 + textBytes > BATCH_TEXT_MAX_BYTES
    ) {
      batch = start_batch();
    }
    // 条漫仍由同一分片审阅。超长页先发前几段，正文随末段发出，只裁决一次。
    for (let offset = 0; offset < files.length; offset += QA_BATCH_MAX_IMAGES) {
      if (offset) batch = start_batch();
      batch.imageFiles.push(...files.slice(offset, offset + QA_BATCH_MAX_IMAGES));
      batch.imageCount = batch.imageFiles.length;
      batch.pageCount++;
      if (offset + QA_BATCH_MAX_IMAGES < files.length) {
        batch.compactText = `=== ${page.path} | pageId=${page.pageId} | slices ${offset + 1}-${offset + QA_BATCH_MAX_IMAGES}/${files.length} (续段见下批) ===`;
      }
    }
    if (textBytes <= BATCH_TEXT_MAX_BYTES) {
      batch.compactText += (batch.compactText ? "\n" : "") + text;
      continue;
    }

    // 超长单页按行续传文字，图片仅随末图批次发送。
    for (const [chunkIndex, chunk] of split_text_chunks(text, BATCH_TEXT_MAX_BYTES).entries()) {
      if (chunkIndex > 0) batch = start_batch();
      batch.compactText = chunk;
    }
  }
  return batches;
}

/**
 * 一次性读取并绑定单个 QA 分片与工程 `items` 快照。
 * 严格按 `(file_path, row_number)` 关联，并按收紧后的图数与字节上限切批。
 */
export function readQaShard(planInput, shardId, items) {
  const plan = read_json(planInput);
  const shards = read_plan_shards(plan);
  const shard = shards.find((item) => item.shardId === shardId);
  if (!shard) throw new Error(`Unknown QA shardId: ${shardId}`);

  const itemByKey = index_project_items(items, new Set(shard.assets)); // 按 `(file_path, row_number)` 建立的工程条目索引。

  let unboundEntries = 0; // 未匹配到工程快照条目的区域计数。
  const pages = shard.pages.map((page) => ({
    ...page,
    entries: page.entries.map((entry) => {
      const item = itemByKey.get(`${page.asset_path}\0${entry.row}`);
      if (!item) unboundEntries++;
      return {
        ...entry,
        item_id: item?.item_id ?? null,
        status: item?.status ?? null,
        src: item?.src ?? "",
        dst: item?.dst ?? "",
      };
    }),
  }));
  const batches = build_qa_batches(pages);
  return {
    shardId: shard.shardId,
    assets: shard.assets,
    pageCount: pages.length,
    imageCount: shard.imageCount,
    unboundEntries,
    pages,
    batches,
  };
}

/** 从子代理结果文件路径提取简短来源标识（取专属目录名，回退文件名）。 */
function qa_result_source(filePath) {
  const dir = path.basename(path.dirname(filePath));
  const base = path.basename(filePath);
  return dir && dir !== "image" && dir !== "work" ? dir : base;
}

/**
 * 汇总逐批追加的 JSONL QA 产物（每行含 `reviewedPages` 及可选的修正/改包/放行/未决列表）。
 * 校验页面覆盖、冲突与 `pageId`/`regionId` 真实性；任一缺口均使 `complete` 为 `false`。
 */
export function mergeQa(planInput, resultFiles) {
  const expectedPages = read_plan_shards(read_json(planInput)).flatMap((s) => s.pages); // 计划中应检的全部页面。
  const expectedPaths = new Set(expectedPages.map((page) => page.path)); // 计划页路径集合，用于校验覆盖率。
  const regionIdsByPage = new Map(); // `page_key -> Map<regionId, entry>`，用于校验改包、未决项与字号封顶合法性。
  for (const page of expectedPages) {
    regionIdsByPage.set(
      page_key(page.asset_path, page.pageId),
      new Map((page.entries ?? []).map((entry) => [entry.regionId, entry])),
    );
  }

  const reviewedPaths = new Set(); // 已确认核查过的页面路径集合。
  const updatesById = new Map(); // 按 `item_id` 去重后的条目修改映射。
  const itemConflicts = []; // 同一 `item_id` 出现异值修改的冲突列表。
  const repairsByAsset = {}; // 按 `asset_path` 分组的轻量改包动作列表。
  const acceptedMinor = []; // 放行轻微瑕疵说明汇总。
  const unresolved = []; // 待主代理仲裁、改包或记入交付说明的未决项。
  const issues = []; // JSONL 破损、未知页/区或违约改包等结构问题。
  let repairActions = 0; // 通过校验的改包动作总数。

  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths");

  for (const file of files) {
    const filePath = path.resolve(file);
    const source = qa_result_source(filePath);
    let rawText;
    try {
      rawText = readFileSync(filePath, "utf8");
    } catch (error) {
      issues.push({
        file: filePath,
        source,
        reason: "unreadable_file",
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const lines = rawText
      .split(/\r?\n/u)
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(({ line }) => line !== "");
    if (!lines.length) {
      issues.push({ file: filePath, source, reason: "empty_result" });
      continue;
    }

    for (const { line, number } of lines) {
      let data;
      try {
        data = JSON.parse(line);
      } catch (error) {
        issues.push({
          file: filePath,
          source,
          line: number,
          reason: "invalid_jsonl",
          detail: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!is_record(data)) {
        issues.push({ file: filePath, source, line: number, reason: "invalid_result_object" });
        continue;
      }

      /** 可选列表允许缺省，传错类型时保留来源供重查。 */
      function read_list(field) {
        const value = data[field];
        if (value === undefined) return [];
        if (Array.isArray(value)) return value;
        issues.push({ file: filePath, source, line: number, reason: `invalid_${field}` });
        return [];
      }

      if (!Array.isArray(data.reviewedPages)) {
        issues.push({ file: filePath, source, line: number, reason: "missing_reviewed_pages" });
      } else {
        for (const pagePath of data.reviewedPages) {
          if (typeof pagePath === "string" && expectedPaths.has(pagePath)) {
            reviewedPaths.add(pagePath);
          } else {
            issues.push({
              file: filePath,
              source,
              line: number,
              reason: "unknown_reviewed_page",
              pagePath,
            });
          }
        }
      }

      for (const update of read_list("itemUpdates")) {
        if (
          !is_record(update) ||
          !Number.isInteger(update.item_id) ||
          update.item_id < 1 ||
          (update.dst === undefined && update.status === undefined)
        ) {
          issues.push({
            file: filePath,
            source,
            line: number,
            reason: "invalid_item_update",
            update,
          });
          continue;
        }
        const existing = updatesById.get(update.item_id);
        if (!existing) updatesById.set(update.item_id, { update, source });
        else if (existing.update.dst !== update.dst || existing.update.status !== update.status) {
          itemConflicts.push({
            item_id: update.item_id,
            existing,
            incoming: { source, update },
          });
        }
      }

      for (const repair of read_list("packageRepairs")) {
        const { action, params, asset_path } = repair ?? {};
        if (
          !is_non_empty_string(asset_path) ||
          !QA_REPAIR_ACTIONS.has(action) ||
          !Array.isArray(params) ||
          !params.length ||
          !params.every(is_record) ||
          // QA 只允许切换已有区域的消字模式，缺失或非法值应在合并时报告。
          (action === "editRegions" &&
            params.some(({ erase }) => erase !== "auto" && erase !== "contour"))
        ) {
          issues.push({
            file: filePath,
            source,
            line: number,
            reason: "invalid_package_repair",
            repair,
          });
          continue;
        }
        const invalid = params.find(
          ({ pageId, regionId }) =>
            !regionIdsByPage.get(page_key(asset_path, pageId))?.has(regionId),
        );
        if (invalid) {
          const { pageId, regionId } = invalid;
          const reason = regionIdsByPage.has(page_key(asset_path, pageId))
            ? "unknown_region_id"
            : "unknown_page_id";
          issues.push({
            file: filePath,
            source,
            line: number,
            reason,
            field: "packageRepairs",
            asset_path,
            pageId,
            regionId,
            repair,
          });
          continue;
        }
        // 常规视觉 QA 仅允许原区切消字模式，禁止在 `packageRepairs` 中夹带手绘多边形或新建补录。
        if (
          action === "editRegions" &&
          params.some(
            (edit) =>
              edit.polygons !== undefined || edit.mode !== undefined || edit.create !== undefined,
          )
        ) {
          issues.push({
            file: filePath,
            source,
            line: number,
            reason: "disallowed_polygon_edit",
            field: "packageRepairs",
            asset_path,
            repair,
          });
          continue;
        }
        // `setStyles` 校验字段白名单、必填 `textColor` 非空与非空改动，并限制 `fontSize` 仅对超大字向下封顶（防误锁高字号触发 `layout_no_fit`）。
        if (action === "setStyles") {
          const invalidStyle = params.find((item) => {
            let changed = false; // 至少存在一个有效样式修改字段。
            for (const [field, value] of Object.entries(item)) {
              if (field === "pageId" || field === "regionId") continue;
              if (!REGION_STYLE_KEYS.has(field)) return true;
              if (field === "textColor" && value === null) return true;
              if (value !== undefined) changed = true;
            }
            return !changed;
          });
          if (invalidStyle) {
            issues.push({
              file: filePath,
              source,
              line: number,
              reason: "invalid_package_repair",
              field: "packageRepairs",
              asset_path,
              repair,
            });
            continue;
          }
          const invalidSize = params.find(({ pageId, regionId, fontSize }) => {
            if (fontSize === undefined || fontSize === null) return false;
            if (!Number.isInteger(fontSize) || fontSize < IMAGE_TEXT_RULES.minimumFontSize)
              return true;
            const entry = regionIdsByPage.get(page_key(asset_path, pageId)).get(regionId); // 前置校验已确保页面与区域存在。
            const shortEdge = Array.isArray(entry.box)
              ? Math.min(entry.box[2], entry.box[3])
              : Infinity; // 区域外接框短边像素上限。
            if (fontSize > shortEdge) return true;
            return typeof entry.fontSize === "number" && fontSize >= entry.fontSize;
          });
          if (invalidSize) {
            issues.push({
              file: filePath,
              source,
              line: number,
              reason: "invalid_font_size_cap",
              field: "packageRepairs",
              asset_path,
              repair,
            });
            continue;
          }
        }
        (repairsByAsset[asset_path] ??= []).push({
          ...repair,
          source,
        });
        repairActions++;
      }

      for (const note of read_list("acceptedMinor")) {
        if (is_non_empty_string(note)) acceptedMinor.push(note.trim());
      }

      for (const entry of read_list("unresolved")) {
        const { asset_path, pageId, regionId, issue } = entry ?? {};
        const regions = regionIdsByPage.get(page_key(asset_path, pageId));
        // 漏检没有现成区域，须以空串明确标出，其他问题必须能定位到真实区域。
        if (
          !is_non_empty_string(issue) ||
          !regions ||
          (regionId !== "" && !regions.has(regionId))
        ) {
          const reason = !is_non_empty_string(issue)
            ? "invalid_unresolved_entry"
            : !regions
              ? "unknown_page_id"
              : "unknown_region_id";
          issues.push({ file: filePath, source, line: number, field: "unresolved", reason, entry });
          continue;
        }
        unresolved.push({ ...entry, source });
      }
    }
  }

  const conflictedIds = new Set(itemConflicts.map(({ item_id }) => item_id));
  const itemUpdates = [...updatesById.entries()]
    .filter(([id]) => !conflictedIds.has(id))
    .map(([, record]) => record.update);
  const missingPages = expectedPages
    .filter((page) => !reviewedPaths.has(page.path))
    .map(({ asset_path, pageId, path: pagePath, qaFiles }) => ({
      asset_path,
      pageId,
      path: pagePath,
      qaFiles,
    }));

  return {
    complete:
      missingPages.length === 0 &&
      itemConflicts.length === 0 &&
      unresolved.length === 0 &&
      issues.length === 0,
    stats: {
      totalPages: expectedPages.length,
      reviewedPages: expectedPages.length - missingPages.length,
      missingPages: missingPages.length,
      itemUpdates: itemUpdates.length,
      repairActions,
      unresolved: unresolved.length,
    },
    missingPages,
    itemConflicts,
    issues,
    itemUpdates,
    repairsByAsset,
    acceptedMinor,
    unresolved,
  };
}

/**
 * 对比首轮基线与最新渲染报告，结合改包页清单客观筛出须定点复核的异常页。
 * 命中口径：`repaired` ∪ `failure` ∪ `new_small_font`（新落入 `<= 12`）∪ `extreme_small_font`（`<= 8`、相对同页上四分位或原图字号骤降）。
 */
export function diffQaReports(baselineInput, currentTargets, repairedPages) {
  const baselinePages = read_report_pages(baselineInput); // 首轮基线页面列表。
  const currentPages = read_report_pages(currentTargets); // 最新渲染报告页面列表。

  const smallRegions = new Set(); // 首轮基线中已处于低字号（`<= 12`）的区域键集合。
  for (const page of baselinePages) {
    const key = page_key(page.asset_path, page.pageId);
    for (const entry of page.entries) {
      if (is_small_font_entry(entry)) smallRegions.add(`${key}\0${entry.regionId}`);
    }
  }

  const currentKeys = new Set(currentPages.map((page) => page_key(page.asset_path, page.pageId)));
  const repairedSet = new Set(); // 本轮实际执行过改包的页面键集合。
  for (const { asset_path, pageId } of repairedPages ?? []) {
    const key = page_key(asset_path, pageId);
    if (!is_non_empty_string(asset_path) || !is_non_empty_string(pageId) || !currentKeys.has(key)) {
      throw new Error(`Repaired page not found in current reports: ${asset_path}/${pageId}`);
    }
    repairedSet.add(key);
  }

  const pagesByAsset = {}; // 按资产聚合的需定点复核 `pageId` 列表。
  const reasons = []; // 各命中页的客观触发源与区域明细。
  for (const page of currentPages) {
    const key = page_key(page.asset_path, page.pageId);
    const triggers = new Set();
    const details = [];
    const { extremeIds } = page_font_stats(page.entries);

    if (repairedSet.has(key)) triggers.add("repaired");
    for (const entry of page.entries) {
      if (is_non_empty_string(entry.reason)) {
        triggers.add("failure");
        details.push({ regionId: entry.regionId, trigger: "failure", reason: entry.reason });
      }
      if (extremeIds.has(entry.regionId)) {
        triggers.add("extreme_small_font");
        details.push({
          regionId: entry.regionId,
          trigger: "extreme_small_font",
          kind: entry.kind,
          fontSize: entry.fontSize,
        });
      } else if (is_small_font_entry(entry) && !smallRegions.has(`${key}\0${entry.regionId}`)) {
        triggers.add("new_small_font");
        details.push({
          regionId: entry.regionId,
          trigger: "new_small_font",
          kind: entry.kind,
          fontSize: entry.fontSize,
        });
      }
    }

    if (triggers.size > 0) {
      (pagesByAsset[page.asset_path] ??= []).push(page.pageId);
      reasons.push({
        asset_path: page.asset_path,
        pageId: page.pageId,
        path: page.path,
        triggers: [...triggers],
        details,
      });
    }
  }

  return {
    totalPages: reasons.length,
    pagesByAsset,
    reasons,
  };
}
