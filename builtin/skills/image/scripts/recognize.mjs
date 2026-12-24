import path from "node:path";

import { read_image_package_manifest, select_image_regions } from "@lg/image";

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

const RECOGNIZE_BATCH_MAX_PAGES = 3; // 阶段一每批固定最多查看 3 页整页标注图，控制单轮视觉密度。

/** 中日文与全角标点跨行直接相连，其余语言按词界补空格；与 layout.py 一致。 */
function is_cjk_join_char(character) {
  const code = character.codePointAt(0);
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** 折叠非高密区域中偶发的物理换行，避免锁死排版引擎自动折行。 */
function collapse_line_wraps(text) {
  let result = "";
  for (const raw of text.split(/\r?\n/u)) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!result) {
      result = piece;
      continue;
    }
    const left = result.at(-1);
    const right = piece[0];
    const needsSpace =
      !is_cjk_join_char(left) &&
      !is_cjk_join_char(right) &&
      !"([{'\"-–—".includes(left) &&
      !".,;:!?)]}'\"".includes(right);
    result = needsSpace ? `${result} ${piece}` : `${result}${piece}`;
  }
  return result;
}

/** 按扫描顺序建立识图计划。只有明确没有候选区的页面可以跳过。 */
export function planRecognize(scans) {
  if (!Array.isArray(scans) || !scans.length) throw new Error("Expected one or more scan results");
  const names = new Set();
  const pageIds = new Set();
  const candidatePages = [];
  const batchSummaries = [];
  let skippedEmptyPages = 0;

  for (const [batchIndex, { name, scan }] of scans.entries()) {
    if (!is_non_empty_string(name) || names.has(name))
      throw new Error(`Invalid or duplicate scan name: ${name}`);
    names.add(name);
    const directory = path.resolve(scan.directory);
    const indexPath = path.join(directory, "annotated", "index.json");
    const index = read_json(indexPath);
    if (!Array.isArray(index?.pages)) {
      throw new Error(`Invalid annotated scan index: ${indexPath}`);
    }
    let batchCandidates = 0;
    for (const page of index.pages) {
      if (
        !Array.isArray(page.regions) ||
        !is_non_empty_string(page.pageId) ||
        pageIds.has(page.pageId)
      ) {
        throw new Error(`Invalid or duplicate page in ${indexPath}: ${page.pageId}`);
      }
      pageIds.add(page.pageId);
      if (!page.regions.length) {
        skippedEmptyPages++;
        continue;
      }
      if (!is_non_empty_string(page.annotatedFile))
        throw new Error(`Missing annotated preview: ${page.pageId}`);
      batchCandidates++;
      candidatePages.push({
        batchIndex,
        batchName: name,
        pageId: page.pageId,
        relativePath: page.relativePath,
        path: `${name}/${page.relativePath}`,
        annotatedFile: path.resolve(directory, page.annotatedFile),
        regions: page.regions,
      });
    }
    batchSummaries.push({
      name,
      directory,
      totalPages: index.pages.length,
      candidatePages: batchCandidates,
    });
  }

  const sharded = planShards(candidatePages, (page) => page.batchName);
  return {
    ...sharded,
    skippedEmptyPages,
    batches: batchSummaries,
  };
}

/** 格式化单页紧凑候选摘要：保留完整 `pageId`、页内短号与高密标记，省略阶段一不消费的 `regionId`。 */
function format_recognize_page(page, index, total) {
  const lines = [`=== [${index + 1}/${total}] ${page.path} | pageId=${page.pageId} ===`];
  const items = page.regions.map((region) => {
    const dir = region.direction === "vertical-rl" ? "V" : "H";
    const dense = region.dense ? ",dense" : "";
    return `${region.num}[${region.kind},${dir}${dense}]`;
  });
  for (let i = 0; i < items.length; i += 8) {
    lines.push(`  ${items.slice(i, i + 8).join(" ")}`);
  }
  return lines.join("\n");
}

/**
 * 读取单个识图翻译分片（`direct` 模式传 `null`），按 `<= 3` 页、`<= 14 KiB` 切批。
 */
export function readRecognizeShard(planInput, shardId) {
  const shard = read_shard(planInput, shardId, "recognize", { allowEmpty: true });
  const pages = shard.pages;
  return {
    shardId: shard.shardId ?? "direct",
    assets: [...new Set(pages.map((page) => page.batchName))],
    pageCount: pages.length,
    pages,
    batches: buildImageBatches(pages, {
      maxPages: RECOGNIZE_BATCH_MAX_PAGES,
      formatPage: format_recognize_page,
      getImage: (page) => page.annotatedFile,
    }),
  };
}

/**
 * 校验并合拢全部识图翻译分片产物，还原真实 `regionId` 并按原扫描批分发 `selected` 与 `translations`。
 * 缺页、未知或截断 `pageId`、越界短号、空原文、翻译模式下空译文或分片冲突均使 `complete` 为 `false`。
 */
export function mergeRecognize(planInput, resultFiles, options = {}) {
  const { translate = true } = options;
  const plan = read_json(planInput);
  const expectedPages = read_plan_shards(plan, "recognize", { allowEmpty: true }).flatMap(
    (s) => s.pages,
  );
  const expectedById = new Map(expectedPages.map((page) => [page.pageId, page]));
  const reviewedPaths = new Set();
  // 保留首份裁决供后续每份结果比对，存在争议的区域不参与封包。
  const decisions = new Map();
  const disputed = new Set();
  const conflicts = [];
  const missed = [];
  const notes = [];
  const issues = [];

  for (const { filePath, source, data, read_list } of read_results(
    resultFiles,
    expectedPages,
    reviewedPaths,
    issues,
  )) {
    if (data.pages !== undefined && !is_record(data.pages)) {
      issues.push({ file: filePath, source, reason: "invalid_pages" });
    } else if (is_record(data.pages)) {
      for (const [pageId, pageRegions] of Object.entries(data.pages)) {
        const page = expectedById.get(pageId);
        if (!page) {
          issues.push({ file: filePath, source, reason: "unknown_page_id", pageId });
          continue;
        }
        if (!is_record(pageRegions)) {
          issues.push({ file: filePath, source, reason: "invalid_page_regions", pageId });
          continue;
        }
        // 短号由标注脚本按页内顺序从 1 连续分配。
        for (const [numKey, entry] of Object.entries(pageRegions)) {
          const region = page.regions[Number(numKey) - 1];
          if (!region || String(region.num) !== numKey) {
            issues.push({
              file: filePath,
              source,
              reason: "unknown_region_num",
              pageId,
              num: numKey,
            });
            continue;
          }
          if (!is_record(entry) || !is_non_empty_string(entry.src)) {
            issues.push({ file: filePath, source, reason: "empty_src", pageId, num: numKey });
            continue;
          }
          const text = entry.src.replace(/\r\n?/gu, "\n").trim();
          const src = region.dense ? text : collapse_line_wraps(text);
          if (translate && !is_non_empty_string(entry.dst)) {
            issues.push({ file: filePath, source, reason: "empty_dst", pageId, num: numKey });
            continue;
          }
          const dst = translate ? entry.dst.replace(/\r\n?/gu, "\n").trim() : "";

          const incoming = { src, dst, source };
          const key = `${pageId}/${region.regionId}`;
          const existing = decisions.get(key);
          if (!existing) decisions.set(key, incoming);
          else if (existing.src !== src || existing.dst !== dst) {
            conflicts.push({
              pageId,
              path: page.path,
              regionId: region.regionId,
              existing,
              incoming,
            });
            disputed.add(key);
          }
        }
      }
    }

    for (const entry of read_list("missed")) {
      if (!is_record(entry) || !expectedById.has(entry.pageId)) {
        issues.push({ file: filePath, source, reason: "invalid_missed_entry", entry });
      } else missed.push({ ...entry, source });
    }
    for (const note of read_list("notes")) {
      if (is_non_empty_string(note)) notes.push(note.trim());
    }
  }

  const batchOutputs = plan.batches.map(({ name, directory }) => ({
    name,
    directory,
    selected: [],
    translations: [],
  }));

  // 严格按计划中的原页序与区域顺序还原，不受分片文件顺序或 JSON 键序影响。
  let selectedRegions = 0;
  for (const page of expectedPages) {
    const targetBatch = batchOutputs[page.batchIndex];
    for (const region of page.regions) {
      const key = `${page.pageId}/${region.regionId}`;
      const decision = decisions.get(key);
      if (!decision || disputed.has(key)) continue;
      const selected = { pageId: page.pageId, regionId: region.regionId, message: decision.src };
      targetBatch.selected.push(selected);
      targetBatch.translations.push({ ...selected, kind: region.kind, dst: decision.dst });
      selectedRegions++;
    }
  }

  const missingPages = expectedPages
    .filter((page) => !reviewedPaths.has(page.path))
    .map(({ batchName, pageId, path: pagePath, annotatedFile }) => ({
      batchName,
      pageId,
      path: pagePath,
      annotatedFile,
    }));

  return {
    complete: missingPages.length === 0 && conflicts.length === 0 && issues.length === 0,
    stats: {
      totalPages: expectedPages.length,
      reviewedPages: expectedPages.length - missingPages.length,
      missingPages: missingPages.length,
      selectedRegions,
      missed: missed.length,
    },
    missingPages,
    conflicts,
    issues,
    missed,
    notes,
    batches: batchOutputs,
  };
}

/**
 * 读取已封包目录的 `items.json` 真实行号，与工程最新 `items` 快照按 `(file_path, row_number)` 对齐，
 * 生成可直接写入 `items.updates` 的回填列表。跳过备用整泡，保留继承的非空译文。
 */
export function buildImportUpdates(packedBatches, merged, projectItems, options = {}) {
  const { translate = true } = options;
  if (!Array.isArray(packedBatches)) throw new Error("Expected packedBatches array");
  if (!Array.isArray(merged?.batches))
    throw new Error("Expected merged recognize result with batches");
  const itemByKey = index_items(
    projectItems,
    new Set(packedBatches.map((batch) => batch.asset_path)),
  );

  const updates = [];
  const unmatched = [];
  const mismatched = [];
  let totalMatched = 0;
  let skippedInherited = 0;

  for (const [index, packed] of packedBatches.entries()) {
    const assetPath = packed?.asset_path;
    const preparedDir = packed?.directory;
    if (!is_non_empty_string(assetPath) || !is_non_empty_string(preparedDir)) {
      throw new Error(`packedBatches[${index}] requires non-empty asset_path and directory`);
    }
    const mergedBatch = merged.batches.find((batch) => batch.name === packed.name);
    if (!mergedBatch) {
      throw new Error(`No matching merged batch for packedBatches[${index}] (${assetPath})`);
    }

    const { book, records } = read_image_package_manifest(path.resolve(preparedDir, "package"));
    const activeRegions = select_image_regions(book);
    const transByKey = new Map(
      (mergedBatch.translations ?? []).map((entry) => [`${entry.pageId}/${entry.regionId}`, entry]),
    );

    for (const [row, record] of records.entries()) {
      const regionKey = `${record.pageId}/${record.regionId}`;
      if (!activeRegions.has(regionKey)) continue; // 备用整泡不入工程条目。
      const entry = transByKey.get(regionKey);
      transByKey.delete(regionKey);

      const item = itemByKey.get(`${assetPath}\0${row}`);
      if (!item || !entry) {
        unmatched.push({
          asset_path: assetPath,
          row,
          pageId: record.pageId,
          regionId: record.regionId,
        });
        continue;
      }
      if (
        item.src !== record.message ||
        record.message !== entry.message ||
        (translate && !is_non_empty_string(entry.dst))
      ) {
        mismatched.push({
          asset_path: assetPath,
          row,
          item_id: item.item_id,
          pageId: record.pageId,
          regionId: record.regionId,
        });
        continue;
      }

      totalMatched++;
      if (translate) {
        // 替换资产也会继承 `EXCLUDED` 和旧译文。保留译文，单独启用本轮选中的条目。
        if (is_non_empty_string(item.dst)) {
          if (item.status === "PROCESSED") skippedInherited++;
          else updates.push({ item_id: item.item_id, fp: item.fp, status: "PROCESSED" });
          continue;
        }
        updates.push({
          item_id: item.item_id,
          fp: item.fp,
          dst: entry.dst,
          status: "PROCESSED",
        });
      } else if (activeRegions.get(regionKey).kind === "unframed" && item.status === "EXCLUDED") {
        // 仅导入不翻译时，把选中入包的 unframed 条目从初始 EXCLUDED 翻正为 NONE。
        updates.push({
          item_id: item.item_id,
          fp: item.fp,
          status: "NONE",
        });
      }
    }
    // 反向核对选区，避免拿错包时只遍历包内记录却报告全部匹配。
    for (const { pageId, regionId } of transByKey.values()) {
      unmatched.push({ asset_path: assetPath, pageId, regionId });
    }
  }

  return {
    updates,
    stats: {
      totalMatched,
      updates: updates.length,
      skippedInherited,
      unmatched: unmatched.length,
      mismatched: mismatched.length,
    },
    unmatched,
    mismatched,
  };
}
