import { readFileSync } from "node:fs";
import path from "node:path";

const SUBAGENT_THRESHOLD = 20; // 总页数超过该值时派发并行子代理，否则主代理直做。
const SHARD_MIN_PAGES = 15; // 合并小片的目标下限，保留自然边界时允许更短。
const SHARD_MAX_PAGES = 30; // 单片页数上限，限制重试范围。
const SHARD_MAX_CONCURRENCY = 4; // 对齐单工程子代理并发槽上限。
const BATCH_TEXT_MAX_BYTES = 14 * 1024; // 留足余量低于 `workspace_run` 16 KiB stdout 截断上限。
const MIN_PREFIX_CLUSTER_AVG = 3; // 同目录文件名按前缀聚类的平均簇长下限，低于该值说明命名杂乱，回退仅按目录聚类。

/** 判断值是否为普通键值对象（排除 null 与数组）。 */
export const is_record = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 判断值是否为非空白字符串。 */
export const is_non_empty_string = (value) => typeof value === "string" && value.trim() !== "";

/** 计划与报告均可直接传对象，或传工作区内已保存的 JSON 路径。 */
export function read_json(input) {
  return typeof input === "string" ? JSON.parse(readFileSync(input, "utf8")) : input;
}

/** 从 `planRecognize` 或 `planQa` 产物中统一读取分片列表；`direct` 模式视为唯一分片。 */
export function read_plan_shards(plan, label, { allowEmpty = false } = {}) {
  const shards = plan?.mode === "subagents" ? plan.shards : plan?.mode === "direct" ? [plan] : null;
  if (!Array.isArray(shards) || !shards.length) {
    throw new Error(`Invalid ${label} plan: expected pages or shards`);
  }
  if (shards.some((s) => !Array.isArray(s?.pages) || (!allowEmpty && !s.pages.length))) {
    throw new Error(`Invalid ${label} plan: expected non-empty pages or shards`);
  }
  return shards;
}

/** 直做计划本身就是唯一分片，只有并行计划需要按编号查找。 */
export function read_shard(input, shardId, label, options) {
  const plan = read_json(input);
  const shards = read_plan_shards(plan, label, options);
  if (plan.mode === "direct") return plan;
  const shard = shards.find((item) => item.shardId === shardId);
  if (!shard) throw new Error(`Unknown ${label} shardId: ${shardId}`);
  return shard;
}

/** 去掉末尾页码、跨页范围和紧邻的分隔符，保留前面的章节号。 */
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

/** 将数组按连续顺序均匀拆分为 `count` 份。 */
function split_even(items, count) {
  const base = Math.floor(items.length / count);
  const extra = items.length % count;
  const slices = [];
  for (let i = 0, offset = 0; i < count; i++) {
    const size = base + (i < extra ? 1 : 0);
    slices.push(items.slice(offset, offset + size));
    offset += size;
  }
  return slices;
}

/**
 * 识图翻译与整册 QA 共用的分流与聚类分片算法（严格保持原始页序）：
 * - `<= 20` 页走 `direct` 主代理直做；
 * - `> 20` 页走 `subagents` 并行分片：优先按资产、目录和前缀聚类，超长分组均分，跨组保留短片。
 */
export function planShards(pages, getAsset) {
  if (!Array.isArray(pages)) throw new Error("Expected pages array for sharding");
  if (pages.length <= SUBAGENT_THRESHOLD) {
    return { mode: "direct", totalPages: pages.length, pages: [...pages], shards: [] };
  }

  // 按相邻页聚类。文件名杂乱时只保留资产和目录边界。
  const entries = pages.map((page) => {
    const file = page.relativePath.replaceAll("\\", "/");
    const asset = getAsset(page);
    return {
      page,
      asset,
      directory: asset + "\0" + path.posix.dirname(file),
      prefix: page_prefix(file),
    };
  });
  const clusters = group_adjacent(entries, (entry) => entry.directory).flatMap(({ items }) => {
    const groups = group_adjacent(items, (entry) => entry.prefix);
    return items.length / groups.length < MIN_PREFIX_CLUSTER_AVG ? [{ items }] : groups;
  });

  // 同簇一次均分，不会产生需要再次平摊的尾片。整册只有一簇时至少拆成两片。
  const blocks = clusters.flatMap(({ items }) => {
    const size = items.length;
    const count =
      size > SHARD_MAX_PAGES
        ? Math.max(
            Math.min(SHARD_MAX_CONCURRENCY, Math.floor(size / SHARD_MIN_PAGES)),
            Math.ceil(size / SHARD_MAX_PAGES),
          )
        : clusters.length === 1
          ? 2
          : 1;
    return split_even(
      items.map(({ page }) => page),
      count,
    ).map((slice) => ({
      asset: items[0].asset,
      directory: items[0].directory,
      pages: slice,
    }));
  });

  // 每轮只看相邻对，先合并最小碎片，同大小时选较短的邻块。最后两片保留并行度。
  for (const scope of ["directory", "asset", null]) {
    while (blocks.length > 2) {
      let best;
      for (let i = 1; i < blocks.length; i++) {
        const left = blocks[i - 1];
        const right = blocks[i];
        if (scope && left[scope] !== right[scope]) continue;
        const small = Math.min(left.pages.length, right.pages.length);
        const total = left.pages.length + right.pages.length;
        if (small >= SHARD_MIN_PAGES || total > SHARD_MAX_PAGES) continue;
        if (!best || small < best.small || (small === best.small && total < best.total)) {
          best = { i, small, total };
        }
      }
      if (!best) break;
      const [right] = blocks.splice(best.i, 1);
      blocks[best.i - 1].pages.push(...right.pages);
    }
  }

  const shards = blocks.map((block, index) => ({
    shardId: `s${index + 1}`,
    pageCount: block.pages.length,
    assets: [...new Set(block.pages.map((page) => getAsset(page)))],
    pages: block.pages,
  }));
  return { mode: "subagents", totalPages: pages.length, shards };
}

/**
 * 识图翻译与整册 QA 共用的图文同步切批器（每页固定 1 张图）：
 * 同时遵守页数上限与 UTF-8 文本字节上限；超长单页按码点续传，图片只随首段发送。
 */
export function buildImageBatches(pages, { maxPages, formatPage, getImage }) {
  const batches = [];
  /** 续传批次只携带文字，下一页另起一批。 */
  function start_batch() {
    const batch = { index: batches.length + 1, pageCount: 0, imageFiles: [], compactText: "" };
    batches.push(batch);
    return batch;
  }

  for (const [index, page] of pages.entries()) {
    const text = formatPage(page, index, pages.length);
    const textBytes = Buffer.byteLength(text);
    let batch = batches.at(-1);
    if (
      !batch?.pageCount ||
      batch.pageCount >= maxPages ||
      Buffer.byteLength(batch.compactText) + 1 + textBytes > BATCH_TEXT_MAX_BYTES
    ) {
      batch = start_batch();
    }
    batch.imageFiles.push(getImage(page));
    batch.pageCount++;
    if (textBytes <= BATCH_TEXT_MAX_BYTES) {
      batch.compactText += (batch.compactText ? "\n" : "") + text;
      continue;
    }

    // 超长单页按 Unicode 码点续传文字，防止截断多字节字符或丢失条目。
    let bytes = 0;
    for (const char of text) {
      const size = Buffer.byteLength(char);
      if (bytes + size > BATCH_TEXT_MAX_BYTES) {
        batch = start_batch();
        bytes = 0;
      }
      batch.compactText += char;
      bytes += size;
    }
  }
  return batches;
}

/** 识图和 QA 共用结果文件读取和页面覆盖检查，单个文件出错仍收集其余结果。 */
export function* read_results(resultFiles, expectedPages, reviewedPaths, issues) {
  const expectedPaths = new Set(expectedPages.map((page) => page.path));
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths");
  for (const file of files) {
    const filePath = path.resolve(file);
    let data;
    try {
      data = read_json(filePath);
    } catch (error) {
      issues.push({
        file: filePath,
        reason: "invalid_json",
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!is_record(data)) {
      issues.push({ file: filePath, reason: "invalid_result_object" });
      continue;
    }
    const source = is_non_empty_string(data.shardId) ? data.shardId.trim() : filePath;

    /** 缺省列表表示没有建议，类型错误则不能视为已通过。 */
    function read_list(field) {
      const value = data[field];
      if (value === undefined) return [];
      if (Array.isArray(value)) return value;
      issues.push({ file: filePath, source, reason: `invalid_${field}` });
      return [];
    }

    if (!Array.isArray(data.reviewedPages)) {
      issues.push({ file: filePath, source, reason: "missing_reviewed_pages" });
    } else {
      for (const pagePath of data.reviewedPages) {
        if (typeof pagePath === "string" && expectedPaths.has(pagePath))
          reviewedPaths.add(pagePath);
        else issues.push({ file: filePath, source, reason: "unknown_reviewed_page", pagePath });
      }
    }

    yield { filePath, source, data, read_list };
  }
}

/** 只索引本次资产。包内行号可有空缺，不能用工程快照的数组下标代替。 */
export function index_items(items, assets) {
  if (!Array.isArray(items))
    throw new Error("Expected project items array from ws.readDataset('items')");
  const index = new Map();
  for (const item of items) {
    // 拼键会把字符串行号和数值行号转成同一个键，不能让异常记录覆盖有效条目。
    if (is_record(item) && assets.has(item.file_path) && Number.isInteger(item.row_number)) {
      index.set(`${item.file_path}\0${item.row_number}`, item);
    }
  }
  return index;
}
