import {
  build_proofreading_row_id,
  type ProofreadingFile,
  type ProofreadingFileSelection,
  clone_proofreading_file_selection,
} from "./proofreading-types";
import type { QualitySnapshot } from "../quality/quality-rule-state";
import {
  PROOFREADING_OUTCOME_GROUPS,
  PROOFREADING_WARNING_CODES,
  clone_proofreading_filter_options,
  create_empty_proofreading_context_page,
  create_empty_proofreading_filter_options,
  create_empty_proofreading_filter_panel_state,
  create_empty_proofreading_list_view,
  resolve_proofreading_outcomes,
  type ProofreadingClientItem,
  type ProofreadingContextDirection,
  type ProofreadingContextPage,
  type ProofreadingEvaluatedItem,
  type ProofreadingEvaluation,
  type ProofreadingFilterOptions,
  type ProofreadingFilterPanelState,
  type ProofreadingFilterPanelTermEntry,
  type ProofreadingListView,
  type ProofreadingItemRecord,
  type ProofreadingSearchScope,
  type ProofreadingWarningCode,
} from "./proofreading-types";
import {
  create_proofreading_client_item,
  compare_proofreading_text,
  sort_proofreading_items,
} from "./list";
import { AppError } from "../error";
import type { TextPreserveRule } from "../text/text-preserve-rules";
import type { TextProcessingConfig } from "../text/text-processing";
import { create_text_keywords_matcher, type TextKeywordsMatcher } from "../text/text-pattern";
import type { ProofreadingSortState } from "./list";
import {
  buildProofreadingEvaluationContext,
  evaluateProofreadingItem,
  type ProofreadingEvaluationContext,
} from "./proofreading-evaluator";
import { read_item_source_text_parts, read_item_translation_text_parts } from "../item-text";

export type { ProofreadingItemRecord } from "./proofreading-types";

type ProofreadingRevisions = {
  files: number;
  items: number;
  quality: number;
  proofreading: number;
};

// 全量同步输入包含项目分段 revision、质量规则快照和完整文本处理配置。
export type ProofreadingSyncInput = {
  projectId: string;
  revisions: ProofreadingRevisions;
  total_item_count: number;
  upsertItems: ProofreadingItemRecord[];
  quality: QualitySnapshot;
  processingConfig: TextProcessingConfig;
};

export type ProofreadingEvaluatedSlice = {
  evaluations: { item_id: number; evaluation: ProofreadingEvaluation }[]; // 请求身份与配置由调用方保留的输入快照拥有。
};

// 已评估同步输入由 worker 结果和主线程质量快照组合而成。
type ProofreadingEvaluatedSyncInput = ProofreadingSyncInput & {
  evaluations: ProofreadingEvaluatedSlice["evaluations"];
};

// 增量输入只携带变化 item，质量规则和文本处理配置沿用已同步状态。
type ProofreadingDeltaInput = {
  projectId: string;
  revisions: ProofreadingRevisions;
  upsertItems: ProofreadingItemRecord[];
};

// 列表视图查询把筛选、搜索、排序和虚拟窗口边界集中传入运行态。
export type ProofreadingListViewQuery = {
  filters: ProofreadingFilterOptions;
  keyword: string;
  scope: ProofreadingSearchScope;
  is_regex: boolean;
  sort_state: ProofreadingSortState | null;
  window_start?: number;
  window_count?: number;
  // 稳定行锚点优先于 window_start，让新视图一次返回目标附近窗口。
  window_anchor?: {
    row_id: string;
    offset: number;
  };
};

// Agent warning 查询只读取真实警告，并使用自然顺序的偏移分页。
export type ProofreadingWarningQuery = {
  warning_types: ProofreadingWarningCode[];
  statuses?: string[];
  file_paths?: string[];
  keywords: string[];
  scope: ProofreadingSearchScope;
  offset: number;
  limit: number;
};

export type ProofreadingWarningPage = {
  total_item_count: number;
  items: ProofreadingClientItem[];
};

// 筛选面板查询只关心当前筛选条件，不需要窗口信息
export type ProofreadingFilterPanelQuery = {
  filters: ProofreadingFilterOptions;
};

// 已构建列表视图的窗口读取请求，view_id 用来隔离过期缓存
export type ProofreadingListWindowQuery = {
  view_id: string;
  start: number;
  count: number;
};

// 行 id 范围读取用于表格选择和批量操作，不需要传回完整 item
export type ProofreadingRowIdsRangeQuery = {
  view_id: string;
  start: number;
  count: number;
};

// 行索引解析留在列表运行态内执行，避免页面为定位一行拉取完整视图
export type ProofreadingRowIndexQuery = {
  view_id: string;
  row_id: string;
};

// 按行 id 回读 item，供编辑弹窗或批量操作获取当前缓存事实
export type ProofreadingItemsByRowIdsQuery = {
  row_ids: string[];
};

// 上下文查询按锚点在同内部文件自然顺序中无状态切片，不接收当前列表 view_id。
export type ProofreadingContextQuery = {
  row_id: string;
  direction?: ProofreadingContextDirection;
  limit?: number;
};

// 列表窗口响应保持轻量，只返回当前窗口内的可见行
export type ProofreadingListWindow = {
  view_id: string;
  start: number;
  row_count: number;
  rows: ProofreadingClientItem[];
};

// 同步状态是页面判断列表缓存是否可继续复用的最小凭据，语言变化必须触发全量重建
export type ProofreadingSyncState = {
  projectId: string;
  sourceLanguage: string;
  targetLanguage: string;
  revisions: ProofreadingRevisions;
  defaultFilters: ProofreadingFilterOptions;
  files: ProofreadingFile[];
};

// 校对完整运行态，GUI 列表与 Agent warning 查询共享同一份评估事实。
type ProofreadingReaderState = {
  projectId: string;
  revisions: ProofreadingRevisions;
  total_item_count: number;
  quality: QualitySnapshot;
  processingConfig: TextProcessingConfig;
  quality_context: ProofreadingEvaluationContext;
  sample_rule_cache: Map<string, TextPreserveRule>;
  files: ProofreadingFile[];
  item_by_id: Map<string, ProofreadingEvaluatedItem>;
  file_order: Map<string, number>; // 文件排列位置只由文件索引拥有。
  natural_row_ids: string[] | null; // 列表、警告查询与上下文共用自然顺序，变化后按需重建。
  outcome_count_by_code: Map<string, number>; // 全部状态用于筛选面板的可选结果。
  translated_outcome_count_by_code: Map<string, number>; // 成功条目共用默认警告选项与生成前计数。
  glossary_term_count_map: Map<string, ProofreadingFilterPanelTermEntry>;
  defaultFilters: ProofreadingFilterOptions;
};

// 列表视图缓存只保存显式查询生成的稳定行 ID 序列，让用户在筛选校对后能先确认重翻结果
type ProofreadingListViewCache = {
  view_id: string;
  projectId: string;
  ordered_row_ids: string[];
  // 让恢复滚动按 row id O(1) 定位，不需要把完整视图传回渲染进程。
  row_index_by_id: Map<string, number>;
};

// 单次筛选查询的预编译上下文，避免在每个 item 上重复构造 Set
type ProofreadingFilterContext = {
  outcome_set: Set<string> | null; // null 表示当前查询忽略翻译结果维度
  files: Map<string, Set<string | null>> | null; // null 表示默认全选；空 Map 表示显式空集。
  glossary_filter_enabled: boolean; // false 表示当前查询忽略术语维度
  glossary_entry_id_set: Set<string>; // 术语缺失筛选直接使用稳定条目身份
  include_without_glossary_miss: boolean; // 是否保留没有术语缺失的条目
};

// 单次搜索查询的预编译上下文，普通文本走包含匹配，正则只编译一次
type ProofreadingSearchContext = {
  matcher: TextKeywordsMatcher; // 由共享文本规则生成的稳定匹配器
  scope: ProofreadingSearchScope; // 当前搜索范围：原文、译文或两者
};

// 内部公共查询形状允许 GUI 完整筛选和 Agent 部分筛选共用一次解析。
type ProofreadingRowsReadQuery = {
  filters: Partial<ProofreadingFilterOptions>;
  keywords: string[];
  scope: ProofreadingSearchScope;
  is_regex: boolean;
  case_sensitive: boolean;
  sort_state: ProofreadingSortState | null;
};

// 查询结果同时携带非法正则诊断，调用方决定展示或转成工具错误。
type ResolvedProofreadingRows = {
  rows: ProofreadingEvaluatedItem[];
  invalid_regex_message: string | null;
};

const PROOFREADING_DEFAULT_WINDOW_COUNT = 160; // 默认窗口大小控制每次返回量，防止大项目一次复制全量行
const PROOFREADING_CONTEXT_DEFAULT_LIMIT = 20; // 单向默认批大小，首屏双侧留出充足滚动缓冲
const PROOFREADING_CONTEXT_MAX_LIMIT = 100; // 收敛单次读取上限，避免异常请求拉取整份大文件

/**
 * 字符串去重保持首次出现顺序，供筛选项使用
 */
function unique_strings(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * 外部筛选输入可能不完整，必须和默认筛选合并后再参与计算
 */
function normalize_runtime_filter_options(args: {
  filters: Partial<ProofreadingFilterOptions> | undefined;
  defaultFilters: ProofreadingFilterOptions;
}): ProofreadingFilterOptions {
  const filters = args.filters;
  const has_outcomes = Array.isArray(filters?.outcomes);
  const has_glossary_entry_ids = Array.isArray(filters?.glossary_entry_ids);
  const has_include_without_glossary_miss =
    typeof filters?.include_without_glossary_miss === "boolean";

  const glossary_entry_ids = has_glossary_entry_ids
    ? unique_strings((filters?.glossary_entry_ids ?? []).map((value) => String(value)))
    : [];

  return {
    outcomes: has_outcomes
      ? unique_strings((filters?.outcomes ?? []).map((value) => String(value)))
      : [...args.defaultFilters.outcomes],
    files: clone_proofreading_file_selection(filters?.files ?? args.defaultFilters.files),
    glossary_entry_ids: has_glossary_entry_ids
      ? glossary_entry_ids
      : [...args.defaultFilters.glossary_entry_ids],
    include_without_glossary_miss: has_include_without_glossary_miss
      ? Boolean(filters?.include_without_glossary_miss)
      : args.defaultFilters.include_without_glossary_miss,
  };
}

/**
 * 术语 miss 只看字段级落实结果。
 */
function item_has_glossary_miss(item: ProofreadingEvaluatedItem): boolean {
  return item.glossary_applications.some((application) =>
    application.fields.some((field) => !field.applied),
  );
}

/**
 * 将可选校对筛选值编译成单次查询上下文，大列表过滤时直接复用集合
 */
function create_proofreading_filter_context(args: {
  filters: Partial<ProofreadingFilterOptions>;
}): ProofreadingFilterContext {
  const glossary_filter_enabled =
    args.filters.glossary_entry_ids !== undefined ||
    args.filters.include_without_glossary_miss !== undefined;

  return {
    outcome_set: args.filters.outcomes === undefined ? null : new Set(args.filters.outcomes),
    files: compile_file_selection(args.filters.files),
    glossary_filter_enabled,
    glossary_entry_id_set: glossary_filter_enabled
      ? new Set(args.filters.glossary_entry_ids ?? [])
      : new Set<string>(),
    include_without_glossary_miss: args.filters.include_without_glossary_miss ?? false,
  };
}

/** 查询开始时编译一次，逐行匹配不拼接或序列化路径。 */
function compile_file_selection(
  selection: ProofreadingFileSelection | undefined,
): Map<string, Set<string | null>> | null {
  if (selection === undefined || selection.mode === "default") return null;
  const files = new Map<string, Set<string | null>>();
  for (const file of selection.values) {
    let paths = files.get(file.file_path);
    if (!paths) files.set(file.file_path, (paths = new Set()));
    paths.add(file.internal_file_path);
  }
  return files;
}

/** 列表和筛选计数使用相同的文件与内部路径范围。 */
function item_matches_files(
  row: ProofreadingEvaluatedItem,
  files: ProofreadingFilterContext["files"],
): boolean {
  if (files === null) return true;
  return files.get(row.file_path)?.has(row.internal_file_path) ?? false;
}

/**
 * 搜索上下文统一使用共享文本规则，普通关键字不再为每个候选文本创建 RegExp
 */
function create_proofreading_search_context(args: {
  keywords: string[];
  is_regex: boolean;
  scope: ProofreadingSearchScope;
  case_sensitive: boolean;
}): ProofreadingSearchContext {
  return {
    matcher: create_text_keywords_matcher({
      keywords: args.keywords,
      is_regex: args.is_regex,
      case_sensitive: args.case_sensitive,
    }),
    scope: args.scope,
  };
}

/**
 * 术语筛选支持“无术语缺失”开关和指定 miss 术语列表两种语义
 */
function item_matches_glossary_filter(
  item: ProofreadingEvaluatedItem,
  context: ProofreadingFilterContext,
): boolean {
  if (!context.glossary_filter_enabled) {
    return true;
  }

  if (!item_has_glossary_miss(item)) {
    return context.include_without_glossary_miss;
  }

  if (context.glossary_entry_id_set.size === 0) {
    return false;
  }

  return item.glossary_applications.some((application) => {
    return (
      context.glossary_entry_id_set.has(application.entry_id) &&
      application.fields.some((field) => !field.applied)
    );
  });
}

/** 条目匹配文件、结果和术语条件，计数复用相同结果映射。 */
function item_matches_filter_context(
  row: ProofreadingEvaluatedItem,
  context: ProofreadingFilterContext,
): boolean {
  const outcome_set = context.outcome_set;
  if (
    outcome_set !== null &&
    !resolve_proofreading_outcomes(row).some((outcome) => outcome_set.has(outcome))
  )
    return false;
  if (!item_matches_files(row, context.files)) return false;
  return item_matches_glossary_filter(row, context);
}

/**
 * 搜索范围决定比较 src、dst 还是二者任一命中；非法正则保持旧语义只提示不裁剪
 */
function matches_proofreading_search_scope(args: {
  item: ProofreadingEvaluatedItem;
  search_context: ProofreadingSearchContext;
}): boolean {
  if (
    args.search_context.matcher.keywords.length === 0 ||
    args.search_context.matcher.invalid_regex !== null
  ) {
    return true;
  }

  if (args.search_context.scope === "src") {
    return read_item_source_text_parts(args.item).some((part) => {
      return args.search_context.matcher.matches(part.text);
    });
  }

  if (args.search_context.scope === "dst") {
    return read_item_translation_text_parts(args.item).some((part) => {
      return args.search_context.matcher.matches(part.text);
    });
  }

  return (
    read_item_source_text_parts(args.item).some((part) => {
      return args.search_context.matcher.matches(part.text);
    }) ||
    read_item_translation_text_parts(args.item).some((part) => {
      return args.search_context.matcher.matches(part.text);
    })
  );
}

/**
 * 计数 map 支持正负增量，归零时删除键避免面板出现空值项
 */
function increment_map_count(map: Map<string, number>, key: string, delta: number): void {
  const next_count = (map.get(key) ?? 0) + delta;
  if (next_count <= 0) {
    map.delete(key);
    return;
  }

  map.set(key, next_count);
}

/**
 * 增量更新时同步维护所有计数索引，避免每次变更都全量重建
 */
function apply_counter_delta(args: {
  state: ProofreadingReaderState;
  item: ProofreadingEvaluatedItem;
  delta: number;
}): void {
  for (const outcome of resolve_proofreading_outcomes(args.item)) {
    increment_map_count(args.state.outcome_count_by_code, outcome, args.delta);
    if (args.item.status === "PROCESSED") {
      increment_map_count(args.state.translated_outcome_count_by_code, outcome, args.delta);
    }
  }

  args.item.glossary_applications.forEach((application) => {
    if (application.fields.every((field) => field.applied)) return;
    const previous_entry = args.state.glossary_term_count_map.get(application.entry_id);
    const next_count = (previous_entry?.count ?? 0) + args.delta;
    if (next_count <= 0) {
      args.state.glossary_term_count_map.delete(application.entry_id);
      return;
    }

    args.state.glossary_term_count_map.set(application.entry_id, {
      entry_id: application.entry_id,
      src: application.src,
      dst: application.dst,
      count: next_count,
    });
  });
}

/**
 * 规范行更新同步重评估警告和筛选计数，查询窗口保留原成员与顺序。
 */
function upsert_runtime_item_in_state(
  state: ProofreadingReaderState,
  item: ProofreadingItemRecord,
): void {
  const item_key = build_proofreading_row_id(item.item_id);
  const previous = state.item_by_id.get(item_key);
  if (previous !== undefined) apply_counter_delta({ state, item: previous, delta: -1 });
  const next: ProofreadingEvaluatedItem = {
    ...item,
    ...evaluateProofreadingItem({
      item,
      quality_context: state.quality_context,
      quality: state.quality,
      processingConfig: state.processingConfig,
      sample_rule_cache: state.sample_rule_cache,
    }),
  };
  state.item_by_id.set(item_key, next);
  apply_counter_delta({ state, item: next, delta: 1 });
}

/**
 * 默认筛选选择分组声明的常用范围，并稳定追加运行时新增的成功检查类型。
 */
function buildDefaultFiltersFromState(state: ProofreadingReaderState): ProofreadingFilterOptions {
  const known_outcomes = PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [...group.outcome_codes]);
  const known_outcome_set = new Set<string>(known_outcomes);
  const default_outcomes = PROOFREADING_OUTCOME_GROUPS.filter(
    (group) => group.selected_by_default,
  ).flatMap((group) => [...group.outcome_codes]);
  const extra_outcomes = [...state.translated_outcome_count_by_code.keys()]
    .filter((outcome) => !known_outcome_set.has(outcome))
    .sort((left, right) => left.localeCompare(right));

  const glossary_entry_ids = [...state.glossary_term_count_map.keys()].sort(
    compare_proofreading_text,
  );

  return {
    outcomes: [...default_outcomes, ...extra_outcomes],
    files: { mode: "default" },
    glossary_entry_ids,
    include_without_glossary_miss: true,
  };
}

/** 自然顺序缓存只保存 ID；窗口滚动和重复查询复用同一顺序。 */
function read_natural_row_ids(state: ProofreadingReaderState): string[] {
  return (state.natural_row_ids ??= sort_proofreading_items(
    [...state.item_by_id.values()],
    null,
    state.file_order,
  ).map((item) => build_proofreading_row_id(item.item_id)));
}

/** 结构变化时一次遍历生成候选和计数，Map 保留内部文件的自然顺序。 */
function refresh_files(state: ProofreadingReaderState): void {
  const counts = new Map<string, Map<string | null, number>>();
  for (const row_id of read_natural_row_ids(state)) {
    const row = state.item_by_id.get(row_id)!;
    let internal_counts = counts.get(row.file_path);
    if (!internal_counts) counts.set(row.file_path, (internal_counts = new Map()));
    const path = row.internal_file_path;
    internal_counts.set(path, (internal_counts.get(path) ?? 0) + 1);
  }
  state.files = [...state.file_order.keys()].flatMap((file_path): ProofreadingFile[] => {
    const internal_counts = counts.get(file_path);
    if (!internal_counts) return [{ file_path, internal_file_path: null, count: 0 }];
    return [...internal_counts].map(([internal_file_path, count]) => ({
      file_path,
      internal_file_path,
      count,
    }));
  });
}

/**
 * 页面只需要同步凭据和默认筛选，完整条目继续留在校对运行态内部按窗口读取
 */
function build_sync_state(state: ProofreadingReaderState): ProofreadingSyncState {
  return {
    projectId: state.projectId,
    sourceLanguage: state.processingConfig.source_language,
    targetLanguage: state.processingConfig.target_language,
    revisions: { ...state.revisions },
    defaultFilters: clone_proofreading_filter_options(state.defaultFilters),
    files: state.files.map((file) => ({ ...file })),
  };
}

/**
 * 虚拟窗口边界在列表运行态内收敛，调用方传入越界值时不会破坏缓存读取
 */
function normalize_window_bounds(args: {
  start: number | undefined;
  count: number | undefined;
  row_count: number;
}): { start: number; count: number } {
  const normalized_start = Math.min(
    Math.max(0, Math.trunc(args.start ?? 0)),
    Math.max(0, args.row_count),
  );
  const normalized_count = Math.max(0, Math.trunc(args.count ?? PROOFREADING_DEFAULT_WINDOW_COUNT));

  return {
    start: normalized_start,
    count: normalized_count,
  };
}

/**
 * 根据缓存 row id 切片回读当前窗口，确保排序与筛选只在构建列表视图时发生一次
 */
function build_window_rows(args: {
  state: ProofreadingReaderState;
  ordered_row_ids: string[];
  start: number;
  count: number;
}): ProofreadingClientItem[] {
  return args.ordered_row_ids
    .slice(args.start, args.start + args.count)
    .flatMap((row_id): ProofreadingClientItem[] => {
      const item = args.state.item_by_id.get(row_id);
      return item ? [create_proofreading_client_item(item)] : [];
    });
}

// 统一维护有序 id 列表和反向索引，避免增量更新忘记重建索引。
function create_list_view_cache(args: {
  view_id: string;
  projectId: string;
  ordered_row_ids: string[];
}): ProofreadingListViewCache {
  return {
    view_id: args.view_id,
    projectId: args.projectId,
    ordered_row_ids: args.ordered_row_ids,
    row_index_by_id: new Map(
      args.ordered_row_ids.map((item_id, index) => {
        return [item_id, index] as const;
      }),
    ),
  };
}

/**
 * worker 返回 ID 与评估事实，原始正文由调用方保留的同次输入快照提供。
 */
export function evaluateProofreadingSlice(
  input: ProofreadingSyncInput,
): ProofreadingEvaluatedSlice {
  const quality_context = buildProofreadingEvaluationContext(input.quality);
  const sample_rule_cache = new Map<string, TextPreserveRule>();
  return {
    evaluations: input.upsertItems.map((item) => ({
      item_id: item.item_id,
      evaluation: evaluateProofreadingItem({
        item,
        quality_context,
        quality: input.quality,
        processingConfig: input.processingConfig,
        sample_rule_cache,
      }),
    })),
  };
}

/**
 * 主运行态从已评估分片重建唯一完整运行态，筛选统计和列表缓存仍只在这里维护。
 */
function create_run_state_from_evaluated(
  input: ProofreadingEvaluatedSyncInput,
): ProofreadingReaderState {
  const state: ProofreadingReaderState = {
    projectId: input.projectId,
    revisions: { ...input.revisions },
    total_item_count: input.total_item_count,
    quality: input.quality,
    processingConfig: { ...input.processingConfig },
    quality_context: buildProofreadingEvaluationContext(input.quality),
    sample_rule_cache: new Map(),
    item_by_id: new Map(),
    files: [],
    file_order: new Map(),
    natural_row_ids: null,
    outcome_count_by_code: new Map(),
    translated_outcome_count_by_code: new Map(),
    glossary_term_count_map: new Map(),
    defaultFilters: create_empty_proofreading_filter_options(),
  };
  const evaluations = new Map(
    input.evaluations.map(({ item_id, evaluation }) => [item_id, evaluation]),
  );
  for (const item of input.upsertItems) {
    const evaluation = evaluations.get(item.item_id);
    if (evaluation === undefined)
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_evaluation_missing", item_id: item.item_id },
      });
    const evaluated: ProofreadingEvaluatedItem = { ...item, ...evaluation };
    state.item_by_id.set(build_proofreading_row_id(item.item_id), evaluated);
    apply_counter_delta({ state, item: evaluated, delta: 1 });
  }
  state.defaultFilters = buildDefaultFiltersFromState(state);
  return state;
}

/** 共享校对筛选、搜索与排序核心，不读写 GUI 列表视图状态。 */
function resolve_proofreading_rows(
  state: ProofreadingReaderState,
  query: ProofreadingRowsReadQuery,
): ResolvedProofreadingRows {
  const context = create_proofreading_filter_context({ filters: query.filters });
  const search = create_proofreading_search_context(query);
  const rows: ProofreadingEvaluatedItem[] = [];
  for (const row_id of read_natural_row_ids(state)) {
    const row = state.item_by_id.get(row_id);
    if (row === undefined || !item_matches_filter_context(row, context)) continue;
    const matches = matches_proofreading_search_scope({ item: row, search_context: search });
    if (matches) rows.push(row);
  }
  return {
    rows:
      query.sort_state === null
        ? rows
        : sort_proofreading_items(rows, query.sort_state, state.file_order),
    invalid_regex_message: search.matcher.invalid_regex?.message ?? null,
  };
}

/**
 * 创建校对运行态实例，集中管理评估事实、GUI 列表缓存和筛选面板数据。
 */
export function createProofreadingReader() {
  let state: ProofreadingReaderState | null = null; // 当前项目的完整运行态，dispose 或跨项目同步前不得泄露给渲染层
  let list_view_cache: ProofreadingListViewCache | null = null; // 最近一次列表视图的排序结果缓存，窗口滚动只读取 id 切片
  let next_list_view_id = 0; // 序号跨重新同步递增，同一读取器内的旧窗口身份不会复用。

  return {
    /** 文件修订只更新排列和候选，旧视图失效后由调用方重新查询。 */
    sync_files(files: readonly { file_path: string }[], revision: number): ProofreadingSyncState {
      if (state === null) throw new AppError("runtime.internal_invariant");
      state.file_order = new Map(files.map((file, index) => [file.file_path, index]));
      state.revisions = { ...state.revisions, files: revision };
      state.natural_row_ids = null;
      refresh_files(state);
      list_view_cache = null;
      return build_sync_state(state);
    },
    /**
     * 合并已评估分片并重建完整运行态，最终索引仍由主 reader 持有。
     */
    sync_evaluated_full(input: ProofreadingEvaluatedSyncInput): ProofreadingSyncState {
      const previous = state;
      state = create_run_state_from_evaluated(input);
      // 文本评估重建不改变同一工程的文件排列，其修订由独立同步入口推进。
      if (previous?.projectId === input.projectId) {
        state.file_order = previous.file_order;
        state.revisions = {
          items: state.revisions.items,
          quality: state.revisions.quality,
          proofreading: state.revisions.proofreading,
          files: previous.revisions.files,
        };
        refresh_files(state);
      }
      list_view_cache = null;
      return build_sync_state(state);
    },
    /**
     * 应用规范行变化，更新评估和计数并保留查询窗口
     */
    apply_item_delta(input: ProofreadingDeltaInput): ProofreadingSyncState {
      if (state === null || state.projectId !== input.projectId) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_runtime_requires_project_sync" },
        });
      }

      const current_state = state;
      const revisions = input.revisions;

      if (
        revisions.quality !== current_state.revisions.quality ||
        revisions.proofreading < current_state.revisions.proofreading
      ) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: {
            reason: "proofreading_runtime_delta_revision_incompatible",
            current_revisions: current_state.revisions,
            input_revisions: revisions,
          },
        });
      }

      current_state.revisions = {
        items: revisions.items,
        quality: revisions.quality,
        proofreading: revisions.proofreading,
        files: current_state.revisions.files,
      };

      for (const item of input.upsertItems) upsert_runtime_item_in_state(current_state, item);
      current_state.defaultFilters = buildDefaultFiltersFromState(current_state);
      // 文本结构由全量同步切换，普通编辑保留当前窗口以便继续阅读。
      return build_sync_state(current_state);
    },
    /**
     * 构建一次新的列表视图，完成筛选、搜索、排序并缓存 row id 顺序供后续窗口读取
     */
    read_list_view(query: ProofreadingListViewQuery): ProofreadingListView {
      if (state === null) {
        return create_empty_proofreading_list_view();
      }

      const filters = normalize_runtime_filter_options({
        filters: query.filters,
        defaultFilters: state.defaultFilters,
      });
      const resolved = resolve_proofreading_rows(state, {
        filters,
        keywords: [query.keyword],
        is_regex: query.is_regex,
        scope: query.scope,
        case_sensitive: false,
        sort_state: query.sort_state,
      });
      next_list_view_id += 1;
      const view_id = `${state.projectId}:${next_list_view_id}`;
      const ordered_row_ids = resolved.rows.map((item) => build_proofreading_row_id(item.item_id));
      list_view_cache = create_list_view_cache({
        view_id,
        projectId: state.projectId,
        ordered_row_ids,
      });
      const anchor_offset = query.window_anchor?.offset ?? 0;
      const anchor_index =
        query.window_anchor === undefined
          ? undefined
          : list_view_cache.row_index_by_id.get(query.window_anchor.row_id);
      const window_bounds = normalize_window_bounds({
        start: anchor_index === undefined ? query.window_start : anchor_index - anchor_offset,
        count: query.window_count,
        row_count: ordered_row_ids.length,
      });

      return {
        projectId: state.projectId,
        revisions: { ...state.revisions },
        view_id,
        row_count: ordered_row_ids.length,
        window_start: window_bounds.start,
        window_rows: build_window_rows({
          state,
          ordered_row_ids,
          start: window_bounds.start,
          count: window_bounds.count,
        }),
        invalid_regex_message: resolved.invalid_regex_message,
      };
    },
    /** 读取真实 warning 分页，不创建、替换或推进 GUI 视图。 */
    read_warning_page(query: ProofreadingWarningQuery): ProofreadingWarningPage {
      if (state === null) {
        return { total_item_count: 0, items: [] };
      }

      // Agent warning 查询只消费成功条目的检查结果；不包含成功状态的显式范围直接为空。
      const warning_outcomes =
        query.statuses === undefined || query.statuses.includes("PROCESSED")
          ? query.warning_types
          : [];
      const outer_paths = query.file_paths === undefined ? null : new Set(query.file_paths);
      const resolved = resolve_proofreading_rows(state, {
        filters: {
          outcomes: warning_outcomes,
          files:
            outer_paths === null
              ? { mode: "default" }
              : {
                  mode: "selected",
                  values: state.files.filter((file) => outer_paths.has(file.file_path)),
                },
        },
        keywords: query.keywords,
        scope: query.scope,
        is_regex: false,
        case_sensitive: false,
        sort_state: null,
      });
      const { rows: items } = resolved;
      const bounds = normalize_window_bounds({
        start: query.offset,
        count: query.limit,
        row_count: items.length,
      });
      return {
        total_item_count: items.length,
        items: items
          .slice(bounds.start, bounds.start + bounds.count)
          .map(create_proofreading_client_item),
      };
    },
    /** 仅统计成功译文的真实警告，同一条目每种警告计一次。 */
    read_warning_count(): number {
      return PROOFREADING_WARNING_CODES.reduce(
        (total, code) => total + (state?.translated_outcome_count_by_code.get(code) ?? 0),
        0,
      );
    },
    /**
     * 失效视图返回空 view_id，空结果视图也能明确识别失效并重新查询
     */
    read_list_window(query: ProofreadingListWindowQuery): ProofreadingListWindow {
      if (
        state === null ||
        list_view_cache === null ||
        list_view_cache.view_id !== query.view_id ||
        list_view_cache.projectId !== state.projectId
      ) {
        return {
          view_id: "",
          start: 0,
          row_count: 0,
          rows: [],
        };
      }

      const window_bounds = normalize_window_bounds({
        start: query.start,
        count: query.count,
        row_count: list_view_cache.ordered_row_ids.length,
      });
      return {
        view_id: list_view_cache.view_id,
        start: window_bounds.start,
        row_count: list_view_cache.ordered_row_ids.length,
        rows: build_window_rows({
          state,
          ordered_row_ids: list_view_cache.ordered_row_ids,
          start: window_bounds.start,
          count: window_bounds.count,
        }),
      };
    },
    /**
     * 返回当前列表窗口的 row id，供渲染层做选择、批量操作和延迟取详情
     */
    read_row_ids_range(query: ProofreadingRowIdsRangeQuery): string[] {
      if (
        state === null ||
        list_view_cache === null ||
        list_view_cache.view_id !== query.view_id ||
        list_view_cache.projectId !== state.projectId
      ) {
        return [];
      }

      const window_bounds = normalize_window_bounds({
        start: query.start,
        count: query.count,
        row_count: list_view_cache.ordered_row_ids.length,
      });
      return list_view_cache.ordered_row_ids.slice(
        window_bounds.start,
        window_bounds.start + window_bounds.count,
      );
    },
    /**
     * 按 row id 在当前列表视图缓存内解析索引，滚动恢复不需要跨线程传输完整 id 列表
     */
    resolve_row_index(query: ProofreadingRowIndexQuery): number | undefined {
      if (
        state === null ||
        list_view_cache === null ||
        list_view_cache.view_id !== query.view_id ||
        list_view_cache.projectId !== state.projectId
      ) {
        return undefined;
      }

      return list_view_cache.row_index_by_id.get(query.row_id);
    },
    /**
     * 按 row id 精确回读条目，避免详情面板为了少量行重新构建完整列表视图
     */
    read_items_by_row_ids(query: ProofreadingItemsByRowIdsQuery): ProofreadingClientItem[] {
      if (state === null) {
        return [];
      }

      const current_state = state;
      return query.row_ids.flatMap((row_id) => {
        const item = current_state.item_by_id.get(row_id);
        return item === undefined ? [] : [create_proofreading_client_item(item)];
      });
    },
    /**
     * 按锚点在同文件与同内部文件自然顺序中无状态切片，不创建或替换当前筛选列表视图。
     */
    read_context_page(query: ProofreadingContextQuery): ProofreadingContextPage {
      if (state === null) {
        return create_empty_proofreading_context_page();
      }

      const current_state = state;
      const natural_row_ids = read_natural_row_ids(current_state);
      const target_index = natural_row_ids.indexOf(query.row_id);
      const target_item = current_state.item_by_id.get(query.row_id);
      if (target_index < 0 || target_item === undefined) {
        return create_empty_proofreading_context_page();
      }

      const { direction = "around", limit = PROOFREADING_CONTEXT_DEFAULT_LIMIT } = query;
      const count = Number.isFinite(limit)
        ? Math.min(PROOFREADING_CONTEXT_MAX_LIMIT, Math.max(1, Math.trunc(limit)))
        : PROOFREADING_CONTEXT_DEFAULT_LIMIT;

      // 从锚点向外探测，多读一条非空原文判断是否还有下一页。空行也可能属于另一个文件。
      const collect = (step: -1 | 1): { items: ProofreadingEvaluatedItem[]; more: boolean } => {
        const items: ProofreadingEvaluatedItem[] = [];
        for (let i = target_index + step; i >= 0 && i < natural_row_ids.length; i += step) {
          // 自然顺序由同一份条目表生成，增删条目时同步失效。
          const item = current_state.item_by_id.get(natural_row_ids[i]!)!;
          if (
            item.file_path !== target_item.file_path ||
            item.internal_file_path !== target_item.internal_file_path
          ) {
            break;
          }
          if (item.src.trim() === "") continue;
          if (items.length >= count) return { items, more: true };
          items.push(item);
        }
        return { items, more: false };
      };

      // 单向续载排除锚点，反向仍有锚点；首屏始终保留正在编辑的条目。
      const before = direction === "after" ? null : collect(-1);
      const after = direction === "before" ? null : collect(1);
      const items = before?.items.reverse() ?? [];
      if (direction === "around") items.push(target_item);
      if (after) items.push(...after.items);
      return {
        rows: items.map(({ item_id, row_number, src, dst, name_src, name_dst }) => ({
          row_id: build_proofreading_row_id(item_id),
          row_number,
          src,
          dst,
          name_src,
          name_dst,
        })),
        has_before: before?.more ?? true,
        has_after: after?.more ?? true,
      };
    },
    /**
     * 构建筛选面板的可选项和计数，每个维度在计算自身时忽略对应筛选以保留可恢复选项
     */
    build_filter_panel(query: ProofreadingFilterPanelQuery): ProofreadingFilterPanelState {
      if (state === null) {
        return create_empty_proofreading_filter_panel_state();
      }

      const filters = normalize_runtime_filter_options({
        filters: query.filters,
        defaultFilters: state.defaultFilters,
      });
      const context = create_proofreading_filter_context({ filters });
      const outcome_count_by_code: Record<string, number> = {};
      const terms = new Map<string, ProofreadingFilterPanelTermEntry>();
      let without_glossary_miss_count = 0;
      for (const item of state.item_by_id.values()) {
        const outcomes = resolve_proofreading_outcomes(item);
        const file_matches = item_matches_files(item, context.files);
        const outcome_set = context.outcome_set;
        const outcome_matches =
          outcome_set === null || outcomes.some((value) => outcome_set.has(value));
        if (file_matches) {
          for (const outcome of outcomes) {
            outcome_count_by_code[outcome] = (outcome_count_by_code[outcome] ?? 0) + 1;
          }
        }
        if (!file_matches || !outcome_matches) continue;
        if (!item_has_glossary_miss(item)) without_glossary_miss_count++;
        if (!item.warnings.some((warning) => warning.code === "GLOSSARY")) continue;
        for (const application of item.glossary_applications) {
          if (application.fields.every((field) => field.applied)) continue;
          const previous = terms.get(application.entry_id);
          terms.set(application.entry_id, {
            entry_id: application.entry_id,
            src: application.src,
            dst: application.dst,
            count: (previous?.count ?? 0) + 1,
          });
        }
      }
      const known_outcomes = PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [
        ...group.outcome_codes,
      ]);
      const known_set = new Set<string>(known_outcomes);
      // 扩展选项来自当前文本结果，查询条件本身不创建面板选项。
      const extra_outcomes = [...state.outcome_count_by_code.keys()]
        .filter((value) => !known_set.has(value))
        .sort((left, right) => left.localeCompare(right));
      return {
        available_outcomes: [...known_outcomes, ...extra_outcomes],
        outcome_count_by_code,
        glossary_term_entries: [...terms.values()].sort(
          (left, right) => right.count - left.count || left.entry_id.localeCompare(right.entry_id),
        ),
        without_glossary_miss_count,
      };
    },
    /**
     * 只释放身份完全一致的项目缓存；禁止用空项目身份清理全局状态。
     */
    dispose_project(projectId: string): void {
      if (state === null) {
        return;
      }

      if (state.projectId !== projectId) {
        return;
      }

      state = null;
      list_view_cache = null;
    },
  };
}
