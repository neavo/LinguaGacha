import {
  is_json_record,
  read_json_record,
  read_json_string,
  type JsonRecord,
  type JsonValue,
  type MutableJsonRecord,
} from "../../domain/json";
import type { ProofreadingCache, ProofreadingCacheResult } from "../cache/proofreading-cache";
import * as AppErrors from "../../shared/error";
import type {
  ProofreadingFilterOptions,
  ProofreadingFileSelection,
  ProofreadingFileRef,
  ProofreadingSearchScope,
} from "../../shared/proofreading/proofreading-types";
import type {
  ProofreadingContextQuery,
  ProofreadingListViewQuery,
  ProofreadingWarningPage,
  ProofreadingWarningQuery,
} from "../../shared/proofreading/proofreading-reader";
import type { ProofreadingSortState } from "../../shared/proofreading/list";
import type { ProjectDataSectionRevisions } from "../../shared/project-event";

/**
 * 提供校对页 JSON 查询适配与后端内部类型化只读查询。
 */
export class ProofreadingQueryService {
  private readonly project_path: string; // 查询必须绑定当前 loaded 工程
  private readonly cache: ProofreadingCache; // 完整条目读取、列表计算和窗口身份由校对缓存拥有。

  /** 绑定工程路径和该工程的校对缓存。 */
  public constructor(options: { projectPath: string; cache: ProofreadingCache }) {
    this.project_path = options.projectPath;
    this.cache = options.cache;
  }

  /** 查询当前校对运行态的真实 warning，不扩张 renderer action 集合。 */
  public query_warnings(
    query: ProofreadingWarningQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingWarningPage>> {
    return this.cache.warnings(query);
  }

  /**
   * 分发校对页唯一查询入口，未知 action 在协议边界直接拒绝。
   */
  public async query(request: JsonRecord): Promise<MutableJsonRecord> {
    const project_path = this.project_path;
    const action = read_json_string(request["action"], "sync");
    if (action === "raw_item") {
      const row_id = request["row_id"];
      const item_id = typeof row_id === "string" ? Number(row_id) : NaN;
      if (!Number.isSafeInteger(item_id) || item_id < 1 || String(item_id) !== row_id) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { field: "row_id" },
        });
      }
      if (request["project_path"] !== project_path) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "stale_proofreading_project" },
        });
      }
      const result = this.cache.rawItem(item_id);
      return this.with_revision(result, { item: result.data as unknown as JsonValue });
    }
    if (action === "sync") {
      const result = await this.cache.sync();
      return this.with_revision(result, {
        syncState: result.data as unknown as JsonValue,
        defaultFilters: result.data.defaultFilters as unknown as JsonValue,
      });
    }
    if (action === "list") {
      const result = await this.cache.list(this.read_list_query(request["query"]));
      return this.with_revision(result, { view: result.data as unknown as JsonValue });
    }
    if (action === "window") {
      const result = await this.cache.window({
        view_id: read_json_string(request["view_id"]),
        start: this.read_number(request["start"], 0),
        count: this.read_number(request["count"], 160),
      });
      return this.with_revision(result, { window: result.data as unknown as JsonValue });
    }
    if (action === "row_ids_range") {
      const result = await this.cache.rowIdsRange({
        view_id: read_json_string(request["view_id"]),
        start: this.read_number(request["start"], 0),
        count: this.read_number(request["count"], 160),
      });
      return this.with_revision(result, { row_ids: result.data as unknown as JsonValue });
    }
    if (action === "row_index") {
      const result = await this.cache.rowIndex({
        view_id: read_json_string(request["view_id"]),
        row_id: read_json_string(request["row_id"]),
      });
      return this.with_revision(result, { row_index: result.data });
    }
    if (action === "items_by_row_ids") {
      const result = await this.cache.itemsByRowIds({
        row_ids: this.read_string_array(request["row_ids"]),
      });
      return this.with_revision(result, { rows: result.data as unknown as JsonValue });
    }
    if (action === "context") {
      const result = await this.cache.context(this.read_context_query(request));
      return this.with_revision(result, { context: result.data as unknown as JsonValue });
    }
    if (action === "warning_count") {
      const result = await this.cache.warningCount();
      return this.with_revision(result, { warningCount: result.data });
    }
    if (action === "filter_panel") {
      const result = await this.cache.filterPanel({
        filters: this.read_filters(request["filters"]),
      });
      return this.with_revision(result, { filterPanel: result.data as unknown as JsonValue });
    }
    throw new AppErrors.AppError("request.validation_failed", {
      diagnostic_context: { reason: "invalid_proofreading_query_action", action },
    });
  }

  /**
   * 每个查询响应都携带计算时的工程身份和 section revision。
   */
  private with_revision(
    result: {
      projectPath: string;
      sectionRevisions: ProjectDataSectionRevisions;
    },
    data: MutableJsonRecord,
  ): MutableJsonRecord {
    return {
      projectPath: result.projectPath,
      sectionRevisions: result.sectionRevisions,
      ...data,
    };
  }

  /**
   * 将公开 list query 归一为校对列表读取器的完整参数。
   */
  private read_list_query(value: JsonValue | undefined): ProofreadingListViewQuery {
    const record = read_json_record(value);
    const window_anchor_record = read_json_record(record["window_anchor"]);
    const window_anchor_row_id = read_json_string(window_anchor_record["row_id"]);
    return {
      filters: this.read_filters(record["filters"] as JsonValue | undefined),
      keyword: read_json_string(record["keyword"]),
      scope: this.read_scope(record["scope"]),
      is_regex: record["is_regex"] === true,
      sort_state: this.read_sort_state(record["sort_state"]),
      window_start: this.read_number(record["window_start"], 0),
      window_count: this.read_number(record["window_count"], 160),
      ...(window_anchor_row_id === ""
        ? {}
        : {
            window_anchor: {
              row_id: window_anchor_row_id,
              offset: this.read_number(window_anchor_record["offset"], 0),
            },
          }),
    };
  }

  /**
   * 只接受稳定过滤字段，术语筛选直接读取 entry_id。
   */
  private read_filters(value: JsonValue | undefined): ProofreadingFilterOptions {
    const record = read_json_record(value);
    return {
      outcomes: this.read_string_array(record["outcomes"] as JsonValue | undefined),
      files: this.read_file_selection(record["files"] as JsonValue | undefined),
      glossary_entry_ids: this.read_string_array(
        record["glossary_entry_ids"] as JsonValue | undefined,
      ),
      include_without_glossary_miss: record["include_without_glossary_miss"] !== false,
    };
  }

  /** 文件引用在 JSON 边界校验，失效选择不能扩大成默认全选。 */
  private read_file_selection(value: JsonValue | undefined): ProofreadingFileSelection {
    if (value === undefined) return { mode: "default" };
    const record = read_json_record(value);
    if (record["mode"] === "default") return { mode: "default" };
    if (record["mode"] !== "selected" || !Array.isArray(record["values"])) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { field: "filters.files" },
      });
    }
    const values = record["values"].map((value): ProofreadingFileRef => {
      const file = read_json_record(value);
      const file_path = file["file_path"];
      const internal_file_path = file["internal_file_path"];
      if (
        typeof file_path !== "string" ||
        (internal_file_path !== null && typeof internal_file_path !== "string")
      ) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { field: "filters.files.values" },
        });
      }
      return { file_path, internal_file_path };
    });
    return { mode: "selected", values };
  }

  /**
   * 排序必须同时具备合法方向和列 id，否则退回默认顺序。
   */
  private read_sort_state(value: unknown): ProofreadingSortState | null {
    if (!is_json_record(value)) {
      return null;
    }
    const record = value;
    const direction = record["direction"];
    if (direction !== "ascending" && direction !== "descending") {
      return null;
    }
    return {
      column_id: read_json_string(record["column_id"]),
      direction,
    };
  }

  /**
   * 搜索范围只允许原文、译文或两者。
   */
  private read_scope(value: unknown): ProofreadingSearchScope {
    return value === "src" || value === "dst" ? value : "all";
  }

  /**
   * 多选过滤统一转换为字符串数组。
   */
  private read_string_array(value: JsonValue | undefined): string[] {
    return Array.isArray(value) ? value.map((entry) => read_json_string(entry)) : [];
  }

  /** 只在请求入口校验方向和正整数，默认值与单页上限由读取端统一决定。 */
  private read_context_query(request: JsonRecord): ProofreadingContextQuery {
    const { direction, limit } = request;
    if (
      direction !== undefined &&
      direction !== "around" &&
      direction !== "before" &&
      direction !== "after"
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { field: "direction" },
      });
    }
    if (
      limit !== undefined &&
      (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { field: "limit" },
      });
    }
    const query: ProofreadingContextQuery = { row_id: read_json_string(request["row_id"]) };
    if (direction !== undefined) query.direction = direction;
    if (limit !== undefined) query.limit = limit;
    return query;
  }

  /**
   * 窗口参数统一截断为非负整数。
   */
  private read_number(value: unknown, fallback: number): number {
    const parsed = Number(value ?? fallback);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
  }
}
