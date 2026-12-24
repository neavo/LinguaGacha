import path from "node:path";

import {
  buildImageBatches,
  index_items,
  read_results,
  is_non_empty_string,
  is_record,
  planShards,
  read_json,
  read_plan_shards,
  read_shard,
} from "./shards.mjs";

const QA_IMAGE_BATCH_SIZE = 10; // 阶段二每批最多并发查看 10 张整页对照图。
const SMALL_FONT_THRESHOLD = 12; // 渲染报告统计和跨轮对比使用同一低字号门槛。
const QA_SINGLE_REPAIR_ACTIONS = new Set(["splitBubble", "mergeBubble"]); // 参数为单个目标对象的轻量改包动作。
// 允许在 `qa-result.json` 中声明的轻量改包动作（需定位画多边形或重划格界的问题记入 `unresolved` 交主代理处理）。
const QA_REPAIR_ACTIONS = new Set([
  ...QA_SINGLE_REPAIR_ACTIONS,
  "editRegions",
  "setFontSizes",
  "setAngles",
  "setTextColors",
]);

/** 构造资产与页编号的复合键，使用 NUL 分隔避免与路径字符冲突。 */
const page_key = (assetPath, pageId) => `${assetPath}\0${pageId}`;

/** 从报告 `path` 中剥离资产前缀，还原与阶段一一致的相对页路径供文件聚类使用。 */
function extract_relative_path(assetPath, fullPath) {
  const prefix = `${assetPath.replaceAll("\\", "/").replace(/\.image$/iu, "")}/`;
  const normalized = String(fullPath ?? "").replaceAll("\\", "/");
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

/** 首轮可复用计划。只有看图时需要从渲染结果拼出绝对路径，交付报告没有 `qa_path`。 */
function read_report_pages(input, requireQa = false) {
  const data = read_json(input);
  if (!requireQa && data?.mode) return read_plan_shards(data, "QA").flatMap((s) => s.pages);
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
        relativePath: extract_relative_path(report.asset_path, file.path),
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
export function is_small_font_entry(entry) {
  return (
    entry?.output === "translated" &&
    typeof entry.fontSize === "number" &&
    entry.fontSize <= SMALL_FONT_THRESHOLD
  );
}

/** 从渲染报告生成整册 QA 计划，沿用识图阶段的文件分组和页序。 */
export function planQa(targets) {
  const pages = read_report_pages(targets, true);
  return planShards(pages, (page) => page.asset_path);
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

/**
 * 一次性读取并绑定单个 QA 分片（或 `direct` 计划）与工程 `items` 快照。
 * 严格按 `(file_path, row_number)` 关联，并按「<= 10 页且 <= 14 KiB」切分图文同步批次。
 */
export function readQaShard(planInput, shardId, items) {
  const shard = read_shard(planInput, shardId, "QA");
  const assetSet = new Set(shard.pages.map((page) => page.asset_path));
  const itemByKey = index_items(items, assetSet);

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
    batches: buildImageBatches(pages, {
      maxPages: QA_IMAGE_BATCH_SIZE,
      formatPage: page_text,
      getImage: (page) => page.qaFile,
    }),
  };
}

/** 汇总分片结果，缺页、冲突、未决或无效输入均须主代理介入。 */
export function mergeQa(planInput, resultFiles) {
  const expectedPages = read_plan_shards(read_json(planInput), "QA").flatMap((s) => s.pages);
  const pageIdsByAsset = new Map();
  for (const page of expectedPages) {
    if (!pageIdsByAsset.has(page.asset_path)) pageIdsByAsset.set(page.asset_path, new Set());
    pageIdsByAsset.get(page.asset_path).add(page.pageId);
  }
  const reviewedPaths = new Set();
  const updatesById = new Map();
  const itemConflicts = [];
  const repairsByAsset = {};
  const acceptedMinor = [];
  const unresolved = [];
  const issues = [];
  let repairActions = 0;

  for (const { filePath, source, read_list } of read_results(
    resultFiles,
    expectedPages,
    reviewedPaths,
    issues,
  )) {
    for (const update of read_list("itemUpdates")) {
      if (
        !is_record(update) ||
        !Number.isInteger(update.item_id) ||
        update.item_id < 1 ||
        (update.dst === undefined && update.status === undefined)
      ) {
        issues.push({ file: filePath, source, reason: "invalid_item_update", update });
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
      const edits = Array.isArray(params) ? params : [params];
      if (
        !is_non_empty_string(asset_path) ||
        !QA_REPAIR_ACTIONS.has(action) ||
        !edits.length ||
        !edits.every(is_record) ||
        (single && Array.isArray(params))
      ) {
        issues.push({ file: filePath, source, reason: "invalid_package_repair", repair });
        continue;
      }
      const ids = pageIdsByAsset.get(asset_path);
      const invalid = edits.find((edit) => !ids?.has(edit.pageId));
      if (invalid) {
        issues.push({
          file: filePath,
          source,
          reason: "unknown_page_id",
          field: "packageRepairs",
          asset_path,
          pageId: invalid.pageId ?? null,
          repair,
        });
        continue;
      }
      // 批量改包接口均要求数组参数，单对象输入在此统一归一化，避免主代理透传时报错。
      (repairsByAsset[asset_path] ??= []).push({
        ...repair,
        params: single ? params : edits,
        source,
      });
      repairActions++;
    }

    for (const note of read_list("acceptedMinor")) {
      if (is_non_empty_string(note)) acceptedMinor.push(note.trim());
    }

    for (const entry of read_list("unresolved")) {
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

  const conflictedIds = new Set(itemConflicts.map(({ item_id }) => item_id));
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
 * 命中口径：`repaired`（改包页）∪ `failure`（任一区域带 `reason`）∪ `new_small_font`（新落入 `fontSize <= 12`）。
 */
export function diffQaReports(baselineInput, currentTargets, repairedPages) {
  const baselinePages = read_report_pages(baselineInput);
  const currentPages = read_report_pages(currentTargets);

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
