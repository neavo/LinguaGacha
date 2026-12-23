import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const QA_SUBAGENT_THRESHOLD = 20; // 总页数超过该值时派发并行子代理执行有限范围快速检查。
const QA_MIN_PAGES_PER_SHARD = 10; // 单只子代理最少页数，避免切碎增加调度开销。
const QA_MAX_PAGES_PER_SHARD = 30; // 单只子代理软上限，匹配图片预算并收敛失败重试半径。
const QA_MAX_CONCURRENCY = 4; // 对齐单工程子代理并发槽上限。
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

/** 仅提取条目变更的核心生效字段做幂等去重与冲突比较，忽略提示性 `reason` 差异。 */
function item_update_payload({ item_id, dst, status }) {
  return {
    item_id,
    ...(dst !== undefined ? { dst } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/** 读取结果对象中的可选数组字段；省略视为空数组，非数组则登记结构异常防止静默吞数据。 */
function read_optional_list(data, field, issues, filePath, source) {
  const value = data[field];
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  issues.push({ file: filePath, source, reason: `invalid_${field}` });
  return [];
}

/** 读取待收拢的 QA 计划（支持直接传 `planQa` 返回对象或 `qa-plan.json` 路径）。 */
function read_expected_pages(planInput) {
  const plan =
    typeof planInput === "string"
      ? JSON.parse(readFileSync(path.resolve(planInput), "utf8"))
      : planInput;
  const pages = !is_record(plan)
    ? null
    : plan.mode === "subagents" && Array.isArray(plan.shards)
      ? plan.shards.flatMap((shard) => (Array.isArray(shard?.pages) ? shard.pages : []))
      : Array.isArray(plan.pages)
        ? plan.pages
        : null;
  if (!pages || pages.length === 0) {
    throw new Error("Invalid QA plan: expected non-empty pages or shards from planQa");
  }
  return pages;
}

/**
 * 读取一组 QA 渲染报告，按总页数决定主代理直查（`<= 20`）或并行子代理分片（`> 20`）。
 * 分片沿原资产与页序连续均分，严格保证每片 10–30 页且单批并发不超过 4 只。
 */
export function planQa(targets) {
  const list = Array.isArray(targets) ? targets : [targets]; // 统一单目标与多目标入参。
  if (list.length === 0) throw new Error("Expected one or more rendered QA targets");

  const pages = []; // 沿原资产与页序展平的全部待查页清单。
  for (const item of list) {
    const reportPath = item?.report?.path;
    if (!is_non_empty_string(item?.qa_path) || !is_non_empty_string(reportPath)) {
      throw new Error(
        "Each QA target requires qa_path and report.path from render({ mode: 'qa' })",
      );
    }
    const qaPath = path.resolve(item.qa_path); // 对照图所在目录，用于拼出绝对路径。
    const resolvedReport = path.resolve(reportPath); // 当前资产的 `report.json` 路径。
    const report = JSON.parse(readFileSync(resolvedReport, "utf8"));
    if (!is_non_empty_string(report?.asset_path) || !Array.isArray(report.files)) {
      throw new Error(`Invalid image QA report: ${resolvedReport}`);
    }
    for (const file of report.files) {
      pages.push({
        asset_path: report.asset_path,
        pageId: file.pageId,
        path: file.path,
        qaFile: path.resolve(qaPath, file.qa),
        entries: Array.isArray(file.entries) ? file.entries : [],
      });
    }
  }
  if (pages.length === 0) throw new Error("QA plan requires at least one rendered page");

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
 * 确定性收拢各子代理产出的 `qa-result.json`，核对页面全覆盖与条目冲突并按资产归类改包指令。
 * 主代理依据 `complete`、`missingPages`、`itemConflicts`、`issues` 与 `unresolved` 决定直接提交或局部介入。
 */
export function mergeQa(planInput, resultFiles) {
  const expectedPages = read_expected_pages(planInput); // 计划中必须覆盖的全部页面。
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected QA result file path or array of paths");

  const expectedPaths = new Set(expectedPages.map((page) => page.path)); // 合法页面路径索引。
  const reviewedPaths = new Set(); // 已确认完成审查的页面路径集合。
  const updatesById = new Map(); // `item_id` -> 首次收录的条目更新及来源分片。
  const conflictedIds = new Set(); // 跨结果文件发生字段冲突的 `item_id`，不进入可提交列表。
  const itemConflicts = []; // 条目冲突明细，交主代理仲裁。
  const repairsByAsset = {}; // 按 `asset_path` 归类的待执行改包指令列表。
  const highRiskByKey = new Map(); // 按 `asset_path/pageId` 去重的高风险页清单。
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
      const existing = updatesById.get(update.item_id);
      if (!existing) updatesById.set(update.item_id, { update, source });
      else if (
        !isDeepStrictEqual(item_update_payload(existing.update), item_update_payload(update))
      ) {
        conflictedIds.add(update.item_id);
        itemConflicts.push({
          item_id: update.item_id,
          existing: { source: existing.source, update: existing.update },
          incoming: { source, update },
        });
      }
    }

    // 校验改包动作白名单与参数载体，提前拦截接口名错位或空载荷。
    for (const repair of read_optional_list(data, "packageRepairs", issues, filePath, source)) {
      if (
        !is_record(repair) ||
        !is_non_empty_string(repair.asset_path) ||
        !QA_REPAIR_ACTIONS.has(repair.action) ||
        (!is_record(repair.params) && !Array.isArray(repair.params))
      ) {
        issues.push({ file: filePath, source, reason: "invalid_package_repair", repair });
        continue;
      }
      (repairsByAsset[repair.asset_path] ??= []).push({ ...repair, source });
      repairActions++;
    }

    for (const page of read_optional_list(data, "highRiskPages", issues, filePath, source)) {
      if (
        !is_record(page) ||
        !is_non_empty_string(page.asset_path) ||
        !is_non_empty_string(page.pageId)
      ) {
        issues.push({ file: filePath, source, reason: "invalid_high_risk_page", page });
        continue;
      }
      const key = `${page.asset_path}/${page.pageId}`;
      if (!highRiskByKey.has(key)) highRiskByKey.set(key, page);
    }

    for (const note of read_optional_list(data, "acceptedMinor", issues, filePath, source)) {
      if (is_non_empty_string(note)) acceptedMinor.push(note.trim());
    }

    // 未决项兼容对象与纯文本，非法项登记 `issues`，绝不静默放行。
    for (const entry of read_optional_list(data, "unresolved", issues, filePath, source)) {
      if (is_record(entry)) unresolved.push({ ...entry, source });
      else if (is_non_empty_string(entry)) unresolved.push({ issue: entry.trim(), source });
      else issues.push({ file: filePath, source, reason: "invalid_unresolved_entry", entry });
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
  const highRiskPages = [...highRiskByKey.values()]; // 去重后的高风险页列表，供定点复核使用。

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
      highRiskPages: highRiskPages.length,
      unresolved: unresolved.length,
    },
    missingPages,
    itemConflicts,
    issues,
    itemUpdates,
    repairsByAsset,
    highRiskPages,
    acceptedMinor,
    unresolved,
  };
}
