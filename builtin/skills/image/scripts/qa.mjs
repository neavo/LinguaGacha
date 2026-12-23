import { readFileSync } from "node:fs";
import path from "node:path";

const QA_SUBAGENT_THRESHOLD = 20; // 总页数超过该值时派发并行子代理执行有限范围快速检查。
const QA_MIN_PAGES_PER_SHARD = 10; // 单只子代理最少页数，避免切碎增加调度开销。
const QA_MAX_PAGES_PER_SHARD = 30; // 单只子代理软上限，匹配图片预算并收敛失败重试半径。
const QA_MAX_CONCURRENCY = 4; // 对齐单工程子代理并发槽上限。
const QA_IMAGE_BATCH_SIZE = 10; // 单次并发 `emitImage` 上限，与视觉 QA 看图批次对齐。
const QA_BATCH_TEXT_MAX_BYTES = 14 * 1024; // 留足余量低于 `workspace_run` 16 KiB 内联 stdout 截断上限。
const SMALL_FONT_THRESHOLD = 12; // 与 `render.mjs` 报告低字号门槛一致，用于跨轮增量筛查。
// 允许在 `qa-result.json` 中声明的轻量改包动作（需定位画多边形或重划格界的问题记入 `unresolved` 交主代理处理）。
const QA_REPAIR_ACTIONS = new Set([
  "splitBubble",
  "mergeBubble",
  "editRegions",
  "setFontSizes",
  "setAngles",
  "setTextColors",
]);

/** 判断值是否为普通键值对象（排除 null 与数组）。 */
const is_record = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** 判断值是否为非空白字符串。 */
const is_non_empty_string = (value) => typeof value === "string" && value.trim() !== "";
/** 构造资产与页编号的复合键，使用 NUL 分隔避免与路径字符冲突。 */
const page_key = (assetPath, pageId) => `${assetPath}\0${pageId}`;

/** 读取结果对象中的可选数组字段；省略视为空数组，非数组则登记结构异常防止静默吞数据。 */
function read_optional_list(data, field, issues, filePath, source) {
  const value = data[field];
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  issues.push({ file: filePath, source, reason: `invalid_${field}` });
  return [];
}

/** 计划与报告均可直接传对象，或传工作区内已保存的 JSON 路径。 */
function read_json(input) {
  return typeof input === "string" ? JSON.parse(readFileSync(input, "utf8")) : input;
}

/** 直查计划本身就是唯一分片，收拢和跨轮对比均按原页序展开。 */
function read_shards(plan) {
  const shards = plan?.mode === "subagents" ? plan.shards : plan?.mode === "direct" ? [plan] : null;
  if (
    !Array.isArray(shards) ||
    !shards.length ||
    shards.some((s) => !Array.isArray(s?.pages) || !s.pages.length)
  ) {
    throw new Error("Invalid QA plan: expected non-empty pages or shards from planQa");
  }
  return shards;
}

/** 首轮可复用计划。只有看图时需要从渲染结果拼出绝对路径，交付报告没有 `qa_path`。 */
function read_report_pages(input, requireQa = false) {
  const data = read_json(input);
  if (!requireQa && data?.mode) return read_shards(data).flatMap((s) => s.pages);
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
      pages.push({
        asset_path: report.asset_path,
        pageId: file.pageId,
        path: file.path,
        ...(requireQa && { qaFile: path.resolve(target.qa_path, file.qa) }),
        entries: file.entries ?? [],
      });
    }
  }
  if (!pages.length) throw new Error("Expected at least one rendered page");
  return pages;
}

/** 判断单条报告区域记录是否处于低字号状态。 */
function is_small_font_entry(entry) {
  return (
    entry?.output === "translated" &&
    typeof entry.fontSize === "number" &&
    entry.fontSize <= SMALL_FONT_THRESHOLD
  );
}

/**
 * 读取一组 QA 渲染报告，按总页数决定主代理直查（`<= 20`）或并行子代理分片（`> 20`）。
 * 分片沿原资产与页序连续均分，严格保证每片 10–30 页且单批并发不超过 4 只。
 */
export function planQa(targets) {
  const pages = read_report_pages(targets, true);
  if (pages.length <= QA_SUBAGENT_THRESHOLD) {
    return { mode: "direct", totalPages: pages.length, pages, shards: [] };
  }

  // 兼顾 4 并发下限（每片 >= 10 页）与单只图片预算软上限（每片 <= 30 页）。
  const shardCount = Math.max(
    Math.min(QA_MAX_CONCURRENCY, Math.floor(pages.length / QA_MIN_PAGES_PER_SHARD)),
    Math.ceil(pages.length / QA_MAX_PAGES_PER_SHARD),
  );
  const baseSize = Math.floor(pages.length / shardCount); // 每片基础页数。
  const extra = pages.length % shardCount; // 前 `extra` 片各多分配 1 页以均匀消余。
  const shards = []; // 按连续页序切出的并行子代理分片列表。
  for (let index = 0, offset = 0; index < shardCount; index++) {
    const size = baseSize + (index < extra ? 1 : 0);
    const slice = pages.slice(offset, offset + size);
    offset += size;
    shards.push({
      shardId: `s${index + 1}`,
      pageCount: slice.length,
      assets: [...new Set(slice.map((page) => page.asset_path))],
      pages: slice,
    });
  }
  return { mode: "subagents", totalPages: pages.length, shards };
}

/**
 * 一次性读取并绑定单个 QA 分片（或 `direct` 计划）与工程 `items` 快照。
 * 严格按 `(file_path, row_number)` 关联，并按「<= 10 页且 <= 14 KiB」切分图文同步批次，避免撞 16 KiB stdout 截断。
 */
export function readQaShard(planInput, shardId, items) {
  if (!Array.isArray(items)) {
    throw new Error("Expected project items array from ws.readDataset('items')");
  }
  const plan = read_json(planInput);
  const shards = read_shards(plan);
  const shard = plan.mode === "direct" ? plan : shards.find((s) => s.shardId === shardId);
  if (!shard) throw new Error(`Unknown QA shardId: ${shardId}`);

  const assetSet = new Set(shard.pages.map((page) => page.asset_path));
  const itemByKey = new Map(); // `${file_path}\0${row_number}` -> 工程条目快照，避免跨资产 `row` 串表。
  for (const item of items) {
    if (is_record(item) && assetSet.has(item.file_path) && Number.isInteger(item.row_number)) {
      itemByKey.set(`${item.file_path}\0${item.row_number}`, item);
    }
  }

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
  return {
    shardId: shard.shardId ?? "direct",
    assets: [...assetSet],
    pageCount: pages.length,
    unboundEntries,
    pages,
    batches: qa_batches(pages),
  };
}

/** 单行保留完整页号和转义后的原译文，便于对照图片定位。 */
function page_text(page, index, total) {
  const lines = [
    `=== [${index + 1}/${total}] ${page.path} | asset=${page.asset_path} | pageId=${page.pageId} ===`,
  ];
  for (const entry of page.entries) {
    const flags = [entry.kind, entry.status ?? "UNBOUND", entry.output];
    if (entry.fontSize !== undefined) flags.push(`fs=${entry.fontSize}`);
    if (entry.reason) flags.push(`ERR=${entry.reason}`);
    lines.push(
      `  #${entry.item_id ?? "?"} ${entry.regionId} [${flags.join("|")}] src=${JSON.stringify(entry.src)} => dst=${JSON.stringify(entry.dst)}`,
    );
  }
  return lines.join("\n");
}

/** 优先整页切批。超长页按 UTF-8 预算续传文字，图片只随首段发送。 */
function qa_batches(pages) {
  const batches = [];
  // 续批不重复计页，下一页另起一批。
  function start_batch() {
    const batch = { index: batches.length + 1, pageCount: 0, imageFiles: [], compactText: "" };
    batches.push(batch);
    return batch;
  }
  for (const [index, page] of pages.entries()) {
    const text = page_text(page, index, pages.length);
    const textBytes = Buffer.byteLength(text);
    let batch = batches.at(-1);
    if (
      !batch?.pageCount ||
      batch.pageCount >= QA_IMAGE_BATCH_SIZE ||
      Buffer.byteLength(batch.compactText) + 1 + textBytes > QA_BATCH_TEXT_MAX_BYTES
    ) {
      batch = start_batch();
    }
    batch.imageFiles.push(page.qaFile);
    batch.pageCount++;
    if (textBytes <= QA_BATCH_TEXT_MAX_BYTES) {
      batch.compactText += (batch.compactText ? "\n" : "") + text;
      continue;
    }

    // 按码点切分，避免截断多字节字符或丢失超长单条译文。
    let bytes = 0;
    for (const char of text) {
      const size = Buffer.byteLength(char);
      if (bytes + size > QA_BATCH_TEXT_MAX_BYTES) {
        batch = start_batch();
        bytes = 0;
      }
      batch.compactText += char;
      bytes += size;
    }
  }
  return batches;
}

/** 汇总分片结果，缺页、冲突、未决或无效输入均须主代理介入。 */
export function mergeQa(planInput, resultFiles) {
  const expectedPages = read_shards(read_json(planInput)).flatMap((s) => s.pages); // 计划中必须覆盖的全部页面。
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected QA result file path or array of paths");

  const expectedPaths = new Set(expectedPages.map((page) => page.path)); // 合法页面路径索引。
  // 页号只在所属资产内有效。用原值查找，避免数字或截断字符串误匹配。
  const pageIdsByAsset = new Map();
  for (const page of expectedPages) {
    if (!pageIdsByAsset.has(page.asset_path)) pageIdsByAsset.set(page.asset_path, new Set());
    pageIdsByAsset.get(page.asset_path).add(page.pageId);
  }
  const reviewedPaths = new Set(); // 已确认完成审查的页面路径集合。
  const updatesById = new Map(); // `item_id` -> 首次收录的条目更新及来源分片。
  const conflictedIds = new Set(); // 跨结果文件发生字段冲突的 `item_id`，不进入可提交列表。
  const itemConflicts = []; // 条目冲突明细，交主代理仲裁。
  const repairsByAsset = {}; // 按 `asset_path` 归类的待执行改包指令列表。
  const acceptedMinor = []; // 汇总的轻微瑕疵放行摘要。
  const unresolved = []; // 须由主代理仲裁的未决项（绝不静默丢弃）。
  const issues = []; // 结果文件解析、字段格式或契约异常记录。
  let repairActions = 0; // 跨资产有效改包动作总数。

  for (const file of files) {
    const filePath = path.resolve(file);
    let data;
    try {
      data = JSON.parse(readFileSync(filePath, "utf8"));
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
    const source = is_non_empty_string(data.shardId) ? data.shardId.trim() : filePath; // 冲突与异常归属标识。

    if (!Array.isArray(data.reviewedPages)) {
      issues.push({ file: filePath, source, reason: "missing_reviewed_pages" });
    } else {
      for (const pagePath of data.reviewedPages) {
        if (typeof pagePath === "string" && expectedPaths.has(pagePath))
          reviewedPaths.add(pagePath);
        else issues.push({ file: filePath, source, reason: "unknown_reviewed_page", pagePath });
      }
    }

    // 校验条目更新：`item_id` 对齐工程正整数主键，且至少修改 `dst` 或 `status` 之一。
    for (const update of read_optional_list(data, "itemUpdates", issues, filePath, source)) {
      if (
        !is_record(update) ||
        !Number.isInteger(update.item_id) ||
        update.item_id < 1 ||
        (update.dst === undefined && update.status === undefined)
      ) {
        issues.push({ file: filePath, source, reason: "invalid_item_update", update });
        continue;
      }
      // 同一条目只比较实际写入字段，说明文字不同不算冲突。
      const existing = updatesById.get(update.item_id);
      if (!existing) updatesById.set(update.item_id, { update, source });
      else if (existing.update.dst !== update.dst || existing.update.status !== update.status) {
        conflictedIds.add(update.item_id);
        itemConflicts.push({
          item_id: update.item_id,
          existing,
          incoming: { source, update },
        });
      }
    }

    // 校验改包动作白名单、载荷与目标 `(asset_path, pageId)` 合法性，提前拦截截断或错位页编号。
    for (const repair of read_optional_list(data, "packageRepairs", issues, filePath, source)) {
      // 分格动作只接收单个对象，其余动作逐项检查，任一页无效则整条退回。
      const { action, params, asset_path } = repair ?? {};
      const edits = Array.isArray(params) ? params : [params];
      if (
        !is_non_empty_string(asset_path) ||
        !QA_REPAIR_ACTIONS.has(action) ||
        !edits.length ||
        !edits.every(is_record) ||
        (Array.isArray(params) && (action === "splitBubble" || action === "mergeBubble"))
      ) {
        issues.push({ file: filePath, source, reason: "invalid_package_repair", repair });
        continue;
      }
      const ids = pageIdsByAsset.get(asset_path);
      const invalid = edits.findIndex((edit) => !ids?.has(edit.pageId));
      if (invalid !== -1) {
        issues.push({
          file: filePath,
          source,
          reason: "unknown_page_id",
          field: "packageRepairs",
          asset_path,
          pageId: edits[invalid].pageId ?? null,
          repair,
        });
        continue;
      }
      (repairsByAsset[asset_path] ??= []).push({ ...repair, source });
      repairActions++;
    }

    for (const note of read_optional_list(data, "acceptedMinor", issues, filePath, source)) {
      if (is_non_empty_string(note)) acceptedMinor.push(note.trim());
    }

    // 纯文本和资产级问题无需页号，页级问题必须能定位到对应资产。
    for (const entry of read_optional_list(data, "unresolved", issues, filePath, source)) {
      if (is_non_empty_string(entry)) {
        unresolved.push({ issue: entry.trim(), source });
        continue;
      }
      if (!is_record(entry)) {
        issues.push({ file: filePath, source, reason: "invalid_unresolved_entry", entry });
        continue;
      }
      const { asset_path, pageId } = entry;
      const ids = pageIdsByAsset.get(asset_path);
      if (pageId !== undefined ? !ids?.has(pageId) : asset_path !== undefined && !ids) {
        issues.push({
          file: filePath,
          source,
          field: "unresolved",
          entry,
          reason: pageId !== undefined ? "unknown_page_id" : "unknown_asset_path",
          asset_path: asset_path ?? null,
          ...(pageId !== undefined && { pageId }),
        });
      } else unresolved.push({ ...entry, source });
    }
  }

  // 冲突 `item_id` 留待主代理按 `itemConflicts` 仲裁，不自动落入可提交列表。
  const itemUpdates = [...updatesById.entries()]
    .filter(([id]) => !conflictedIds.has(id))
    .map(([, record]) => record.update);
  const missingPages = expectedPages
    .filter((page) => !reviewedPaths.has(page.path))
    .map(({ asset_path, pageId, path: pagePath, qaFile }) => ({
      asset_path,
      pageId,
      path: pagePath,
      qaFile,
    })); // 未被任何结果文件覆盖的目标页。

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
 * 命中口径：`repaired`（改包页）∪ `failure`（任一区域带 `reason`）∪ `new_small_font`（新落入 `fontSize <= 12`）。
 */
export function diffQaReports(baselineInput, currentTargets, repairedPages) {
  const baselinePages = read_report_pages(baselineInput);
  const currentPages = read_report_pages(currentTargets);

  // 只需记住首轮已是低字号的区域，跨页重复的 `regionId` 不共用状态。
  const smallRegions = new Set();
  for (const page of baselinePages) {
    const key = page_key(page.asset_path, page.pageId);
    for (const entry of page.entries) {
      if (is_small_font_entry(entry)) smallRegions.add(`${key}\0${entry.regionId}`);
    }
  }

  const currentKeys = new Set(currentPages.map((page) => page_key(page.asset_path, page.pageId)));
  const repairedSet = new Set();
  for (const { asset_path, pageId } of repairedPages ?? []) {
    const key = page_key(asset_path, pageId);
    if (!is_non_empty_string(asset_path) || !is_non_empty_string(pageId) || !currentKeys.has(key)) {
      throw new Error(`Repaired page not found in current reports: ${asset_path}/${pageId}`);
    }
    repairedSet.add(key);
  }

  const pagesByAsset = {};
  const reasons = [];
  for (const page of currentPages) {
    const key = page_key(page.asset_path, page.pageId);
    const triggers = new Set();
    const details = [];

    if (repairedSet.has(key)) triggers.add("repaired");
    for (const entry of page.entries) {
      if (is_non_empty_string(entry.reason)) {
        triggers.add("failure");
        details.push({ regionId: entry.regionId, trigger: "failure", reason: entry.reason });
      }
      if (is_small_font_entry(entry) && !smallRegions.has(`${key}\0${entry.regionId}`)) {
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
