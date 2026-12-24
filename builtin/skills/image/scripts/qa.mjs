import { readFileSync } from "node:fs";
import path from "node:path";
import { index_project_items } from "./pages.mjs";

const SHARD_MIN_IMAGES = 10; // 同目录/同资产相邻小片合并与启用多片并行的图数门槛。
const SHARD_MAX_IMAGES = 25; // 单片预览图上限，控制大包 TTFB 与重试成本。
const SHARD_MAX_WORKLOAD = 260; // 单片工作量上限（图数×4 + 区域数），避免高密页失衡。
const IMAGE_WEIGHT = 4; // 每张预览图折算的区域数。
const QA_BATCH_MAX_IMAGES = 5; // 每批最多并发查看 5 张 QA 预览图，防止视觉稀释放水。
const QA_SPREAD_BATCH_MAX_IMAGES = 3; // 含宽幅双页跨页时进一步收紧单批画幅。
const SPREAD_ASPECT_RATIO = 1.4; // 单页宽高比达到该值视为宽幅双页，降低同批画幅密度。
const BATCH_TEXT_MAX_BYTES = 14 * 1024; // 留足余量低于 `workspace_run` 16 KiB stdout 截断上限。
const MIN_PREFIX_CLUSTER_AVG = 3; // 同目录文件名按前缀聚类的平均簇长下限。

const SMALL_FONT_THRESHOLD = 12; // 渲染报告统计与新增低字号对比门槛。
const EXTREME_SMALL_FONT_THRESHOLD = 8; // 绝对极低字号硬门槛，无论首轮是否存在都触发客观复核。
const RELATIVE_SMALL_FONT_RATIO = 0.45; // 相对同页已译字号中位数的骤降比例门槛。
const RELATIVE_SMALL_FONT_MAX = 14; // 相对骤降同时满足字号不高于该值，过滤大标题旁正常正文。
const RELATIVE_SMALL_FONT_MIN_PEERS = 3; // 同页至少具备该数量已译绘字区时才计算中位数。

const QA_SINGLE_REPAIR_ACTIONS = new Set(["splitBubble", "mergeBubble"]); // 参数为单对象的轻量改包动作。
const QA_REPAIR_ACTIONS = new Set([
  ...QA_SINGLE_REPAIR_ACTIONS,
  "editRegions",
  "setFontSizes",
  "setAngles",
  "setTextColors",
]); // QA 允许记录的全部轻量改包动作。

/** 判断值是否为普通键值对象（排除 null 与数组）。 */
const is_record = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 判断值是否为非空白字符串。 */
const is_non_empty_string = (value) => typeof value === "string" && value.trim() !== "";

/** 计划与报告均可直接传对象，或传工作区内已保存的 JSON 路径。 */
const read_json = (input) =>
  typeof input === "string" ? JSON.parse(readFileSync(input, "utf8")) : input;

/** 构造资产与页编号的复合键，使用 NUL 分隔避免与路径字符冲突。 */
const page_key = (assetPath, pageId) => `${assetPath}\0${pageId}`;

/** 去掉末尾页码、跨页范围和紧邻分隔符，保留前面的章节前缀。 */
function page_prefix(file) {
  return path.posix
    .parse(file)
    .name.replace(/[\s._-]*\d+(?:[-~]\d+)?$/u, "")
    .replace(/[\s._-]+$/u, "")
    .toLowerCase();
}

/** 按自然顺序将相邻同键元素聚合为连续分组。 */
function group_adjacent(items, getKey) {
  const groups = [];
  for (const item of items) {
    const key = getKey(item);
    const last = groups.at(-1);
    if (last && last.key === key) last.items.push(item);
    else groups.push({ key, items: [item] });
  }
  return groups;
}

/** 单页不能跨分片。每次取页前同时检查图数与区域负担，避免稀疏页集中到末片。 */
function split_by_workload(pages, splitSingleGroup) {
  const images = pages.reduce((sum, page) => sum + page.qaFiles.length, 0);
  const load = pages.reduce((sum, page) => sum + page_workload(page), 0);
  const count = Math.max(
    Math.ceil(images / SHARD_MAX_IMAGES),
    Math.ceil(load / SHARD_MAX_WORKLOAD),
  );
  // 单组且预览图数超过单片下限时，按图数拆出多片供并行处理。
  const target =
    load / (splitSingleGroup && count === 1 ? Math.ceil(images / SHARD_MIN_IMAGES) : count);
  const blocks = [];
  for (const page of pages) {
    const weight = page_workload(page);
    let block = blocks.at(-1);
    if (
      !block ||
      block.images + page.qaFiles.length > SHARD_MAX_IMAGES ||
      block.load + weight > SHARD_MAX_WORKLOAD ||
      block.load + weight / 2 >= target
    ) {
      block = { pages: [], images: 0, load: 0 };
      blocks.push(block);
    }
    block.pages.push(page);
    block.images += page.qaFiles.length;
    block.load += weight;
  }
  return blocks;
}

/** 条漫按实际预览图数计费，密集页另计区域数。 */
const page_workload = (page) => page.qaFiles.length * IMAGE_WEIGHT + page.entries.length;

/** 从报告 `path` 中剥离资产前缀，还原相对页路径供文件聚类使用。 */
function extract_relative_path(assetPath, fullPath) {
  const prefix = `${assetPath.replaceAll("\\", "/").replace(/\.image$/iu, "")}/`;
  const normalized = String(fullPath ?? "").replaceAll("\\", "/");
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

/** 统一从 `planQa` 产物读取全部非空分片。 */
function read_plan_shards(plan) {
  const shards = Array.isArray(plan?.shards) && plan.shards.length ? plan.shards : null;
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
  const targets = Array.isArray(data) ? data : [data];
  const pages = [];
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
      const qaFiles = requireQa ? file.qaFiles.map((rel) => path.resolve(target.qa_path, rel)) : [];
      if (requireQa && !qaFiles.length) {
        throw new Error(`Missing QA preview path in report for page: ${file.pageId}`);
      }
      pages.push({
        asset_path: report.asset_path,
        pageId: file.pageId,
        relativePath: extract_relative_path(report.asset_path, file.path),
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

/** 找出单页内命中极低字号硬门槛的区域编号集合（绝对 `<= 8` 或相对同页中位数骤降）。 */
export function find_extreme_small_font_ids(entries) {
  const painted = (entries ?? []).filter(
    (entry) => entry?.output === "translated" && typeof entry.fontSize === "number",
  ); // 同页实际绘字的条目，用于估算常规字号中位数。
  let median = null; // 同页实绘字号中位数（样本不足时为 `null`）。
  if (painted.length >= RELATIVE_SMALL_FONT_MIN_PEERS) {
    const sorted = painted.map((entry) => entry.fontSize).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  const flagged = new Set(); // 命中极低字号门槛的区域编号集合。
  for (const entry of painted) {
    if (
      entry.fontSize <= EXTREME_SMALL_FONT_THRESHOLD ||
      (median !== null &&
        entry.fontSize <= RELATIVE_SMALL_FONT_MAX &&
        entry.fontSize < median * RELATIVE_SMALL_FONT_RATIO)
    ) {
      flagged.add(entry.regionId);
    }
  }
  return flagged;
}

/** 构建单个分片摘要对象。 */
function build_shard_record(shardId, pages) {
  const imageCount = pages.reduce((sum, page) => sum + page.qaFiles.length, 0);
  const regionCount = pages.reduce((sum, page) => sum + (page.entries?.length ?? 0), 0);
  const workload = imageCount * IMAGE_WEIGHT + regionCount;
  return {
    shardId,
    pageCount: pages.length,
    imageCount,
    regionCount,
    workload,
    assets: [...new Set(pages.map((page) => page.asset_path))],
    pages,
  };
}

/**
 * 从渲染报告生成子代理 QA 分片计划：
 * - 按资产与目录聚类，不跨资产硬拼；
 * - 按工作量（图数 + 区域密度）均衡切分并按重→轻（LPT）排序，减少最后一片的等待时间。
 */
export function planQa(targets) {
  const pages = read_report_pages(targets, true);
  const totalImages = pages.reduce((sum, page) => sum + page.qaFiles.length, 0);

  const entries = pages.map((page) => {
    const file = page.relativePath;
    return {
      page,
      directory: page.asset_path + "\0" + path.posix.dirname(file),
      prefix: page_prefix(file),
    };
  });
  const clusters = group_adjacent(entries, (entry) => entry.directory).flatMap(({ items }) => {
    const groups = group_adjacent(items, (entry) => entry.prefix);
    return items.length / groups.length < MIN_PREFIX_CLUSTER_AVG ? [{ items }] : groups;
  });

  const blocks = clusters.flatMap(({ items }) =>
    split_by_workload(
      items.map(({ page }) => page),
      clusters.length === 1,
    ),
  );
  // 相邻小片优先在目录内合并，再尝试同一资产；超过单角色门槛时至少保留两片供并行处理。
  const minBlocks = totalImages > SHARD_MIN_IMAGES ? 2 : 1;
  for (const sameDirectory of [true, false]) {
    for (let i = 1; i < blocks.length && blocks.length > minBlocks;) {
      const left = blocks[i - 1];
      const right = blocks[i];
      const a = left.pages.at(-1);
      const b = right.pages[0];
      if (
        a.asset_path !== b.asset_path ||
        (sameDirectory &&
          path.posix.dirname(a.relativePath) !== path.posix.dirname(b.relativePath)) ||
        Math.min(left.images, right.images) >= SHARD_MIN_IMAGES ||
        left.images + right.images > SHARD_MAX_IMAGES ||
        left.load + right.load > SHARD_MAX_WORKLOAD
      ) {
        i++;
        continue;
      }
      left.pages.push(...right.pages);
      left.images += right.images;
      left.load += right.load;
      blocks.splice(i, 1);
    }
  }
  // 稳定降序让重片先启动，等重时保留原顺序。
  const shards = blocks
    .sort((a, b) => b.load - a.load)
    .map((block, index) => build_shard_record(`s${index + 1}`, block.pages));

  return {
    totalPages: pages.length,
    totalImages,
    shards,
  };
}

/** 单行保留完整页号、状态与极低字号告警，便于对照图片定位。 */
function page_text(page, index, total) {
  const extremeIds = find_extreme_small_font_ids(page.entries);
  const sliceNote = page.qaFiles.length > 1 ? ` | slices=${page.qaFiles.length}` : "";
  const lines = [
    `=== [${index + 1}/${total}] ${page.path} | asset=${page.asset_path} | pageId=${page.pageId}${sliceNote} ===`,
  ];
  for (const entry of page.entries) {
    const flags = [entry.kind, entry.status ?? "UNBOUND", entry.output];
    if (entry.fontSize !== undefined) flags.push(`fs=${entry.fontSize}`);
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
  const chunks = [];
  let current = "";
  let currentBytes = 0;

  /** 追加片段，超出上限时先切出当前块。 */
  const push_piece = (piece, separator) => {
    const prefix = current ? separator : "";
    const pieceBytes = Buffer.byteLength(prefix + piece);
    if (current && currentBytes + pieceBytes > maxBytes) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    const next = current ? `${current}${separator}${piece}` : piece;
    current = next;
    currentBytes = Buffer.byteLength(next);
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

/** 将分片页面切成图文同步批次：控图数密度（常规 <= 5、含宽幅双页 <= 3）且文本 <= 14 KiB。 */
function build_qa_batches(pages) {
  const batches = [];
  /** 续图和续文也占用独立批次，调用方按数组顺序消费。 */
  function start_batch() {
    const batch = {
      index: batches.length + 1,
      pageCount: 0,
      imageCount: 0,
      hasSpread: false,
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
    const isSpread = page.width / page.height >= SPREAD_ASPECT_RATIO;

    let batch = batches.at(-1);
    const nextHasSpread = Boolean(batch?.hasSpread || isSpread);
    const limit = nextHasSpread ? QA_SPREAD_BATCH_MAX_IMAGES : QA_BATCH_MAX_IMAGES;
    if (
      !batch?.pageCount ||
      batch.imageCount + files.length > limit ||
      Buffer.byteLength(batch.compactText) + 1 + textBytes > BATCH_TEXT_MAX_BYTES
    ) {
      batch = start_batch();
    }
    // 条漫仍由同一分片审阅。超长页先发前几段，正文随末段发出，只裁决一次。
    const pageLimit = isSpread ? QA_SPREAD_BATCH_MAX_IMAGES : QA_BATCH_MAX_IMAGES;
    for (let offset = 0; offset < files.length; offset += pageLimit) {
      if (offset) batch = start_batch();
      batch.imageFiles.push(...files.slice(offset, offset + pageLimit));
      batch.imageCount = batch.imageFiles.length;
      batch.pageCount++;
      batch.hasSpread ||= isSpread;
      if (offset + pageLimit < files.length) {
        batch.compactText = `=== ${page.path} | pageId=${page.pageId} | slices ${offset + 1}-${offset + pageLimit}/${files.length} (续段见下批) ===`;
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
  return batches.map(({ hasSpread: _hasSpread, ...batch }) => batch);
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

  const itemByKey = index_project_items(items, new Set(shard.assets));

  let unboundEntries = 0;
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
  const expectedPages = read_plan_shards(read_json(planInput)).flatMap((s) => s.pages);
  const expectedPaths = new Set(expectedPages.map((page) => page.path));
  const regionIdsByPage = new Map(); // page_key -> Set<regionId>
  for (const page of expectedPages) {
    regionIdsByPage.set(
      page_key(page.asset_path, page.pageId),
      new Set((page.entries ?? []).map((entry) => entry.regionId)),
    );
  }

  const reviewedPaths = new Set(); // 已确认核查过的页面路径集合。
  const updatesById = new Map(); // 按 `item_id` 去重后的条目修改映射。
  const itemConflicts = []; // 同一 `item_id` 出现异值修改的冲突列表。
  const repairsByAsset = {}; // 按 `asset_path` 分组的轻量改包动作列表。
  const acceptedMinor = []; // 放行轻微瑕疵说明汇总。
  const unresolved = []; // 待主代理重划格界、仲裁或记入交付说明的未决项。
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
        const single = QA_SINGLE_REPAIR_ACTIONS.has(action);
        const edits = single ? [params] : params;
        if (
          !is_non_empty_string(asset_path) ||
          !QA_REPAIR_ACTIONS.has(action) ||
          !Array.isArray(edits) ||
          !edits.length ||
          !edits.every(is_record)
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
        const invalid = edits.find(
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
          edits.some(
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
 * 命中口径：`repaired` ∪ `failure` ∪ `new_small_font`（新落入 `<= 12`）∪ `extreme_small_font`（`<= 8` 或相对同页中位数骤降）。
 */
export function diffQaReports(baselineInput, currentTargets, repairedPages) {
  const baselinePages = read_report_pages(baselineInput);
  const currentPages = read_report_pages(currentTargets);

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
    const extremeIds = find_extreme_small_font_ids(page.entries);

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
