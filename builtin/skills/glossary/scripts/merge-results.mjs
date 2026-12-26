import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeLiteralText } from "@lg/utils/literal-matcher";
import { matchLiterals } from "./match-literals.mjs";
import { analyzeRelations } from "./relations.mjs";

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" }); // 按用户可见字素切分，避免拆坏代理对与组合字符
const DEFAULT_OUT_PATH = "work/glossary-merged.json"; // 默认完整合并产物落盘路径
// 仅对通用 Unicode 有大小写字母（覆盖拉丁/西里尔/希腊/亚美尼亚等）检查词内粘连与大小写变体。
const CASED_LETTER_RE = /\p{LC}/u;

/** 合并扫描与紧凑报告的统一配额，严控报告低于 workspace_run 16 KiB 内联上限。 */
const LIMITS = Object.freeze({
  reportBytes: 14500, // 报告 UTF-8 字节上限
  matchesPerPattern: 12, // 单条规则保留的样本命中上限
  shortCollisionGraphemes: 3, // 触发词内粘连碰撞提示的最大字素长度
  minCoveringRootGraphemes: 2, // 过滤 relations 全名节点时要求词根至少 2 个字素，避免单字短词误盖
  notesPerSeed: 3, // 单条线索最多汇总的说明条数
  collisionSamples: 2, // 单条碰撞风险最多附带的上下文样例数
  seedSamples: 2, // 单条未覆盖线索最多附带的原文样本数
  reportShardConflicts: 20, // 报告中分片冲突展示上限
  reportExistingConflicts: 20, // 报告中既有冲突展示上限
  reportCaseVariants: 40, // 报告中大小写建议展示上限
  reportCollisionRisks: 18, // 报告中碰撞风险展示上限
  reportContainsPairs: 35, // 报告中包含/等价关系展示上限
  reportUncoveredSeeds: 30, // 报告中未覆盖线索展示上限
  clipNote: 48, // 线索说明截断字符上限
  clipRelationLabel: 24, // 关系标签截断字符上限
  clipSample: 56, // 命中样本原文截断字符上限
  clipInfo: 44, // 既有冲突 info 截断字符上限
  collisionRadius: 6, // 碰撞位置前后各保留的 UTF-16 码元数
});

/** 计算文本的用户可见字素长度。 */
function graphemeLength(text) {
  let count = 0;
  for (const _ of SEGMENTER.segment(text)) count += 1;
  return count;
}

/** 折叠空白换行并按 Unicode 码点安全截断，防止破坏单行报告格式。 */
function clip(text, maxChars) {
  const collapsed = String(text ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  if (collapsed.length <= maxChars) return collapsed; // UTF-16 长度不超限则码点数必不超限
  const chars = Array.from(collapsed.slice(0, maxChars * 2 + 2)); // 覆盖至第 maxChars+1 个码点
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : collapsed;
}

/** 按 UTF-8 字节上限沿字素边界安全截断报告文本。 */
function clipUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n...(clipped, full details in merged JSON)";
  const budget = maxBytes - Buffer.byteLength(suffix, "utf8"); // 扣除截断提示后的可用字节预算
  let bytes = 0;
  let end = 0;
  for (const { segment } of SEGMENTER.segment(text)) {
    const segBytes = Buffer.byteLength(segment, "utf8");
    if (bytes + segBytes > budget) break;
    bytes += segBytes;
    end += segment.length;
  }
  return text.slice(0, end) + suffix;
}

/** 匹配坐标是 UTF-16 偏移，相邻字母可能占两个码元。词根过滤与碰撞检查共用同一边界。 */
function touchesCasedLetter(text, start, end) {
  return (
    /\p{LC}$/u.test(text.slice(Math.max(0, start - 2), start)) ||
    /^\p{LC}/u.test(text.slice(end, end + 2))
  );
}

/** 含大小写字母文字须满足独立词边界，避免 `Al` 误盖 `Albert`；无大小写文字按连续子串判断。 */
function matchesCoveringRoot(target, norm, hasCasedLetter) {
  let from = 0;
  while (from <= target.length - norm.length) {
    const idx = target.indexOf(norm, from);
    if (idx === -1) return false;
    if (!hasCasedLetter) return true;
    if (!touchesCasedLetter(target, idx, idx + norm.length)) return true;
    from = idx + 1;
  }
  return false;
}

/** 读取并归并各分片规则、关系与跨维线索：同译名取安全并集，异译名记入去重冲突清单。 */
async function loadShards(resultPaths) {
  const bySrc = new Map(); // 每个原文按译名归并，保留首见顺序供主代理仲裁
  const allRelations = []; // 汇总各子代理产出的实体语义关系
  const explicitSeeds = []; // 先收齐分片规则，再按规则的大小写策略归并线索
  const shardStats = []; // 各分片产出条数摘要

  for (const filePath of resultPaths) {
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    const rules = Array.isArray(raw.rules) ? raw.rules : [];
    const relations = Array.isArray(raw.relations) ? raw.relations : [];
    const seeds = Array.isArray(raw.new_seeds) ? raw.new_seeds : [];
    shardStats.push(
      `${path.basename(path.dirname(filePath))}:${rules.length}r/${relations.length}rel/${seeds.length}seed`,
    );
    allRelations.push(...relations);

    explicitSeeds.push(...seeds);

    for (const rule of rules) {
      // 保留 src 原始首尾空白（仅校验非空白），避免破坏带边界空格防碰撞的字面量规则。
      const src = String(rule?.src ?? "");
      const dst = String(rule?.dst ?? "").trim();
      const info = String(rule?.info ?? "").trim();
      const case_sensitive = Boolean(rule?.case_sensitive);
      if (!src.trim() || !dst) continue;
      const variants = bySrc.get(src) ?? new Map();
      bySrc.set(src, variants);
      const existing = variants.get(dst);
      if (existing) {
        existing.case_sensitive ||= case_sensitive;
        if (info.length > existing.info.length) existing.info = info;
      } else {
        variants.set(dst, { dst, info, case_sensitive });
      }
    }
  }

  // 等所有分片补齐同译名的信息后再生成冲突，避免仲裁看到过期的大小写设置或说明。
  const mergedRules = [];
  const shardConflicts = [];
  for (const [src, variants] of bySrc) {
    const [a, ...alternatives] = variants.values();
    mergedRules.push({ src, ...a });
    for (const b of alternatives) shardConflicts.push({ src, a, b });
  }

  return { mergedRules, shardConflicts, allRelations, explicitSeeds, shardStats };
}

/** 过滤已覆盖的线索。所有候选都要核验命中，只有报告限制展示条数。 */
function selectCandidateSeeds(explicitSeeds, allRelations, allRules) {
  const sensitiveForms = new Set(); // 同形敏感规则存在时，不能用已覆盖的写法为其他大小写变体作证
  const coveredSens = new Set(); // 大小写敏感规则的规范化集合
  const coveredInsens = new Set(); // 大小写不敏感规则的规范化集合
  const rootRules = []; // 长度 >=2 字素的规则词根，用于过滤 relations 全名噪音

  for (const entry of allRules) {
    const src = String(entry?.src ?? "");
    if (!src.trim()) continue;
    const cs = Boolean(entry.case_sensitive);
    const norm = normalizeLiteralText(src, cs);
    (cs ? coveredSens : coveredInsens).add(norm);
    if (cs) sensitiveForms.add(normalizeLiteralText(src, false));
    if (graphemeLength(src) >= LIMITS.minCoveringRootGraphemes) {
      rootRules.push({
        src,
        norm,
        case_sensitive: cs,
        hasCasedLetter: CASED_LETTER_RE.test(norm),
      });
    }
  }

  const seedMap = new Map(); // 先登记显式线索，关系节点只补充说明或新增悬空实体
  /** 同形敏感规则只覆盖原写法，其余线索保留不区分大小写的召回能力。 */
  const registerSeed = (src, note, fromRelation) => {
    const cleanSrc = String(src ?? "").trim();
    if (!cleanSrc) return;
    const folded = normalizeLiteralText(cleanSrc, false);
    const caseSensitive = sensitiveForms.has(folded);
    const key = caseSensitive ? normalizeLiteralText(cleanSrc, true) : folded;
    const existing = seedMap.get(key);
    const cleanNote = clip(note, LIMITS.clipNote);
    if (!existing) {
      seedMap.set(key, {
        src: cleanSrc,
        notes: cleanNote ? [cleanNote] : [],
        fromRelation,
        caseSensitive,
      });
      return;
    }

    if (
      cleanNote &&
      !existing.notes.includes(cleanNote) &&
      existing.notes.length < LIMITS.notesPerSeed
    ) {
      existing.notes.push(cleanNote);
    }
  };

  // 同时兼容 `{ src, note }` 对象与纯字面量字符串两种线索写法。
  for (const rawSeed of explicitSeeds) {
    const src = typeof rawSeed === "string" ? rawSeed : rawSeed?.src;
    const note = typeof rawSeed === "string" ? "" : rawSeed?.note;
    registerSeed(src, note, false);
  }

  // 将 relations 中出现但未建规则的实体一并纳入悬空体检，零命中节点（如中文译名）会在匹配后自动过滤。
  for (const rel of allRelations) {
    const label = clip(rel?.label ?? "", LIMITS.clipRelationLabel);
    const note = label ? `relation:${label}` : "relation";
    registerSeed(rel?.from, note, true);
    registerSeed(rel?.to, note, true);
  }

  const candidates = [];
  for (const entry of seedMap.values()) {
    const normSens = normalizeLiteralText(entry.src, true);
    const normInsens = normalizeLiteralText(entry.src, false);
    if (coveredSens.has(normSens) || coveredInsens.has(normInsens)) continue; // 精确覆盖一律跳过

    let coveringRoot = "";
    for (const rule of rootRules) {
      if (rule.src.length <= coveringRoot.length) continue;
      const target = rule.case_sensitive ? normSens : normInsens;
      if (matchesCoveringRoot(target, rule.norm, rule.hasCasedLetter)) coveringRoot = rule.src;
    }
    // relations 全名节点若已被 >=2 字素词根覆盖则直接滤除；显式 new_seeds 保留并标注词根。
    if (entry.fromRelation && coveringRoot !== "") continue;
    candidates.push({ ...entry, coveringRoot });
  }

  return candidates;
}

/** 执行零命中剔除、既有术语增量对账、大小写变体建议与短词词内粘连碰撞体检。 */
function reconcileRules(mergedRules, existingList, evidencePatterns) {
  const existingBySensitive = new Map(); // 既有术语严格规范化索引
  const existingByInsensitive = new Map(); // 既有术语大小写不敏感索引
  for (const entry of existingList) {
    const src = String(entry?.src ?? "");
    if (!src.trim()) continue;
    const normSens = normalizeLiteralText(src, true);
    if (!existingBySensitive.has(normSens)) existingBySensitive.set(normSens, entry);
    const normInsens = normalizeLiteralText(src, false);
    const list = existingByInsensitive.get(normInsens) ?? [];
    list.push(entry);
    existingByInsensitive.set(normInsens, list);
  }

  const zeroHits = []; // 原文零命中而自动剔除的规则
  const creates = []; // 确认可新增的候选规则
  const existingConflicts = []; // 与既有规则字段有差异、须主代理仲裁的条目
  const unchangedSkipped = []; // 与既有规则完全一致而跳过的条目
  const collisionRisks = []; // 短有大小写字母规则出现词内粘连命中的风险提示
  const caseVariantSuggest = []; // 不区分大小写却命中不同大小写写法的建议列表
  const hitCounts = Object.create(null); // 每条归并规则的命中条目数

  for (let i = 0; i < mergedRules.length; i += 1) {
    const rule = mergedRules[i];
    const pat = evidencePatterns[i];
    const hits = pat?.matched_item_count ?? 0;
    hitCounts[rule.src] = hits;
    if (hits === 0) {
      zeroHits.push(rule.src);
      continue;
    }

    // 两者均大小写敏感时须严格规范化相等才算同一条目；任一方不敏感时按不敏感等价比对。
    const ruleNormSens = normalizeLiteralText(rule.src, true);
    const exactOld = existingBySensitive.get(ruleNormSens);
    const insensCandidates = existingByInsensitive.get(normalizeLiteralText(rule.src, false)) ?? [];
    const old =
      exactOld ?? insensCandidates.find((entry) => !rule.case_sensitive || !entry.case_sensitive);
    if (old) {
      const oldDst = String(old.dst ?? "").trim();
      const oldInfo = String(old.info ?? "").trim();
      const oldCs = Boolean(old.case_sensitive);
      const infoChanged = rule.info !== "" && rule.info !== oldInfo;
      if (oldDst === rule.dst && oldCs === rule.case_sensitive && !infoChanged) {
        unchangedSkipped.push(rule.src);
        continue;
      }
      existingConflicts.push({
        id: old.id,
        fp: old.fp,
        src: old.src,
        existing: { dst: oldDst, case_sensitive: oldCs, info: oldInfo },
        proposed: {
          src: rule.src,
          dst: rule.dst,
          case_sensitive: rule.case_sensitive,
          info: rule.info,
        },
      });
    } else {
      creates.push(rule);
    }

    const hasCasedLetter = CASED_LETTER_RE.test(rule.src); // 是否含区分大小写的字母
    if (!hasCasedLetter || !pat?.matches?.length) continue;

    // 仅当大小写敏感规范化结果与规则本身不同时，才判定为真实的大小写变体（排除全角等兼容等价差异）。
    if (!rule.case_sensitive) {
      const hasOtherCase = pat.matches.some((m) => {
        return m.ranges.some(
          (rg) => normalizeLiteralText(m.text.slice(rg.start, rg.end), true) !== ruleNormSens,
        );
      });
      if (hasOtherCase) caseVariantSuggest.push(rule.src);
    }

    // 短词词内粘连碰撞提示：相邻出现同类有大小写字母时附上下文片段供主代理确认。
    if (graphemeLength(rule.src) <= LIMITS.shortCollisionGraphemes) {
      const interior = [];
      for (const m of pat.matches) {
        const text = m.text;
        for (const rg of m.ranges) {
          if (touchesCasedLetter(text, rg.start, rg.end)) {
            const ctx = clip(
              text.slice(
                Math.max(0, rg.start - LIMITS.collisionRadius),
                rg.end + LIMITS.collisionRadius,
              ),
              LIMITS.clipSample,
            );
            interior.push(`#${m.item_id}:${ctx}`);
            break;
          }
        }
        if (interior.length >= LIMITS.collisionSamples) break;
      }
      if (interior.length > 0) {
        collisionRisks.push({ src: rule.src, dst: rule.dst, hits, interior });
      }
    }
  }

  return {
    zeroHits,
    creates,
    existingConflicts,
    unchangedSkipped,
    collisionRisks,
    caseVariantSuggest,
    hitCounts,
  };
}

/** 合并既有与本次新增规则，调用 `analyzeRelations` 筛出涉及新增项的包含/等价关系。 */
function analyzeContainsPairs(existingList, creates) {
  if (creates.length === 0) return [];
  const combinedEntries = [
    ...existingList
      .filter((e) => String(e?.src ?? "").trim() !== "")
      .map((e, i) => ({
        id: `e:${i}`,
        src: String(e.src),
        case_sensitive: Boolean(e.case_sensitive),
      })),
    ...creates.map((r, i) => ({ id: `n:${i}`, src: r.src, case_sensitive: r.case_sensitive })),
  ];
  if (combinedEntries.length < 2) return [];
  const { relations } = analyzeRelations(combinedEntries);
  const idToLabel = new Map(
    combinedEntries.map((e) => [e.id, e.id.startsWith("e:") ? `${e.src}[existing]` : e.src]),
  );
  return relations
    .filter(
      (rel) =>
        (rel.reason === "contains" || rel.reason === "equivalent") &&
        rel.entry_ids.some((id) => id.startsWith("n:")),
    )
    .map((rel) => `${rel.reason}:${rel.entry_ids.map((id) => idToLabel.get(id)).join(">")}`);
}

/** 拼装并按字节上限裁剪紧凑合并摘要报告，供主代理单次读完并定向仲裁。 */
function formatReport(data, outPath) {
  const lines = [
    `# MERGE_REPORT (${outPath})`,
    `Shards: ${data.shardStats.join(" | ")}`,
    `Existing=${data.existingCount}, Creates=${data.creates.length}, ExistingConflicts=${data.existingConflicts.length}, UnchangedSkipped=${data.unchangedSkipped.length}, ShardConflicts=${data.shardConflicts.length}, ZeroHitsDropped=${data.zeroHits.length}, CollisionRisks=${data.collisionRisks.length}, CaseVariantSuggest=${data.caseVariantSuggest.length}, Contains=${data.containsPairs.length}, UncoveredSeeds=${data.seedDetails.length}`,
  ];
  if (data.shardConflicts.length > 0) {
    lines.push("\n## SHARD_CONFLICTS");
    for (const c of data.shardConflicts.slice(0, LIMITS.reportShardConflicts)) {
      lines.push(
        `- ${c.src}: A=${c.a.dst}(cs=${c.a.case_sensitive}) vs B=${c.b.dst}(cs=${c.b.case_sensitive})`,
      );
    }
  }
  if (data.existingConflicts.length > 0) {
    lines.push("\n## EXISTING_CONFLICTS (review before updating existing entries by id/fp)");
    for (const c of data.existingConflicts.slice(0, LIMITS.reportExistingConflicts)) {
      lines.push(
        `- [${c.id}] ${c.src}: OLD=${c.existing.dst}(cs=${c.existing.case_sensitive}, ${clip(c.existing.info, LIMITS.clipInfo)}) vs NEW=${c.proposed.dst}(cs=${c.proposed.case_sensitive}, ${clip(c.proposed.info, LIMITS.clipInfo)})`,
      );
    }
  }
  if (data.caseVariantSuggest.length > 0) {
    lines.push(`\n## CASE_VARIANT_SUGGEST (${data.caseVariantSuggest.length})`);
    lines.push(data.caseVariantSuggest.slice(0, LIMITS.reportCaseVariants).join(", "));
  }
  if (data.collisionRisks.length > 0) {
    lines.push("\n## COLLISION_RISKS");
    for (const c of data.collisionRisks.slice(0, LIMITS.reportCollisionRisks)) {
      lines.push(`- ${c.src}=>${c.dst}(${c.hits}): ${c.interior.join(" | ")}`);
    }
  }
  if (data.containsPairs.length > 0) {
    lines.push(`\n## CONTAINS_OR_EQUIV (${data.containsPairs.length})`);
    lines.push(data.containsPairs.slice(0, LIMITS.reportContainsPairs).join(", "));
  }
  if (data.seedDetails.length > 0) {
    lines.push(`\n## UNCOVERED_SEEDS (${data.seedDetails.length})`);
    for (const s of data.seedDetails.slice(0, LIMITS.reportUncoveredSeeds)) {
      const meta = [s.covering_root ? `root:${s.covering_root}` : "", s.note]
        .filter(Boolean)
        .join("; ");
      const tag = meta ? `[${meta}] ` : "";
      lines.push(`- ${s.src}(${s.hits}): ${tag}${s.samples.join(" | ")}`);
    }
  }
  if (data.creates.length > 0) {
    lines.push(`\n## NEW_CREATES_COMPACT (${data.creates.length})`);
    lines.push(data.creates.map((r) => `${r.src}=>${r.dst}`).join(" | "));
  }
  return clipUtf8(lines.join("\n"), LIMITS.reportBytes);
}

/**
 * 合并多路子代理产出的术语规则并执行增量对账与质量体检。
 * - 多路按 `src` 归并：同译名时 `case_sensitive` 取安全并集，异译名记入 `shard_conflicts`。
 * - 传入 `existingEntries` 时按增量对账分为 `creates` / `existing_conflicts` / `unchanged_skipped`，
 *   绝不静默覆盖既有术语，并将既有与新增合集送入 `analyzeRelations` 检查新旧包含/等价关系。
 * - 汇总各分片 `new_seeds` 与 `relations` 中尚未建规则的悬空实体，按精确覆盖去重后核验原文命中，供主代理闭环补漏。
 */
export async function mergeResults(
  resultPaths,
  itemsIterable,
  { existingEntries = [], outPath = DEFAULT_OUT_PATH } = {},
) {
  const existingList = Array.isArray(existingEntries) ? existingEntries : []; // 既有术语数组归一化
  const { mergedRules, shardConflicts, allRelations, explicitSeeds, shardStats } =
    await loadShards(resultPaths);

  const candidateSeeds = selectCandidateSeeds(explicitSeeds, allRelations, [
    ...mergedRules,
    ...existingList,
  ]);
  const patterns = [
    ...mergedRules.map((r, i) => ({ key: `r${i}`, text: r.src, case_sensitive: r.case_sensitive })),
    ...candidateSeeds.map((seed, i) => ({
      key: `s${i}`,
      text: seed.src,
      case_sensitive: seed.caseSensitive,
    })),
  ];
  const evidence =
    patterns.length > 0
      ? await matchLiterals(itemsIterable, {
          patterns,
          max_matches_per_pattern: LIMITS.matchesPerPattern,
          include_text: true,
        })
      : { patterns: [] };

  const reconciled = reconcileRules(mergedRules, existingList, evidence.patterns);
  const containsPairs = analyzeContainsPairs(existingList, reconciled.creates);

  // 保留至少命中 1 条的真实未覆盖线索（过滤 0 命中幻觉或中文译名节点），纯漏网项优先、同层按命中数降序。
  const seedDetails = candidateSeeds
    .map((seed, i) => {
      const pat = evidence.patterns[mergedRules.length + i];
      const samples = (pat?.matches ?? [])
        .slice(0, LIMITS.seedSamples)
        .map((m) => `#${m.item_id}:${clip(m.text, LIMITS.clipSample)}`);
      return {
        src: seed.src,
        note: seed.notes.join("; "),
        source: seed.fromRelation ? "relation" : "new_seed",
        covering_root: seed.coveringRoot || undefined,
        hits: pat?.matched_item_count ?? 0,
        samples,
      };
    })
    .filter((s) => s.hits >= 1)
    .sort(
      (a, b) =>
        Number(Boolean(a.covering_root)) - Number(Boolean(b.covering_root)) || b.hits - a.hits,
    );

  // 落盘完整明细并返回紧凑摘要报告。
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(
    outPath,
    JSON.stringify(
      {
        creates: reconciled.creates,
        existing_conflicts: reconciled.existingConflicts,
        unchanged_skipped: reconciled.unchangedSkipped,
        shard_conflicts: shardConflicts,
        zero_hits: reconciled.zeroHits,
        collision_risks: reconciled.collisionRisks,
        case_variant_suggest: reconciled.caseVariantSuggest,
        contains_pairs: containsPairs,
        uncovered_seeds: seedDetails,
        relations: allRelations,
        hit_counts: reconciled.hitCounts,
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    outPath,
    createsCount: reconciled.creates.length,
    existingConflictsCount: reconciled.existingConflicts.length,
    unchangedSkippedCount: reconciled.unchangedSkipped.length,
    shardConflictsCount: shardConflicts.length,
    zeroHitsCount: reconciled.zeroHits.length,
    uncoveredSeedsCount: seedDetails.length,
    report: formatReport(
      {
        shardStats,
        existingCount: existingList.length,
        shardConflicts,
        containsPairs,
        seedDetails,
        ...reconciled,
      },
      outPath,
    ),
  };
}
