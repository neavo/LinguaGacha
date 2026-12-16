import type { AgentChatSnapshot } from "@shared/agent";
import { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { createProjectFetch } from "@frontend/app/desktop/scoped-api";
import { createTranslationExportStore } from "@frontend/app/session/translation-export/translation-export-store";
import {
  createQualityRuleStatisticsStore,
  resolveQualityRuleStatisticsInvalidationScope,
} from "@frontend/app/session/quality-rule-statistics-store";
import type { ProjectTranslationStats } from "@shared/project-translation-stats";
import type { RouteId } from "@frontend/app/navigation/types";
import { is_json_record, type JsonRecord } from "@domain/json";
import { read_project_settings } from "@domain/project-settings";
import { read_batch_task_list_snapshot } from "@shared/batch-task";
import { createBatchTaskSnapshotStore } from "./batch-task-snapshot-store";
import { createProjectChangeSignalStore } from "./project-change-signal-store";
import type {
  ProjectChangeApplyResult,
  ProjectChangeEventForState,
} from "./desktop-project-change-types";
import type { ProjectSnapshot, QualityRuleCounts } from "./desktop-state-context";
import type { ProjectSessionUiStateKey } from "@frontend/app/session/project-session-ui-state-context";

export type OpenProjectSnapshot = ProjectSnapshot & {
  projectId: string;
  name: string;
  quality_rule_counts: QualityRuleCounts;
};

const RECENT_EVENTS = 256;
type AgentErrorHandler = ConstructorParameters<typeof AgentChatStore>[1];

/** 将后端快照中的列表型质量规则条数规范化为冻结对象，缺失字段统一回落到 0。 */
function read_quality_rule_counts(value: unknown): QualityRuleCounts {
  const record = is_json_record(value) ? value : {};
  const count = (key: keyof QualityRuleCounts): number =>
    typeof record[key] === "number" && Number.isFinite(record[key]) ? record[key] : 0;
  return Object.freeze({
    glossary: count("glossary"),
    text_preserve: count("text_preserve"),
    pre_replacement: count("pre_replacement"),
    post_replacement: count("post_replacement"),
  });
}

/** 单工程回执和工程列表使用同一快照形状。 */
function read_open_project_snapshot(payload: JsonRecord): OpenProjectSnapshot | undefined {
  if (!is_json_record(payload.project)) return;
  const { project } = payload;
  if (typeof project.projectId !== "string" || typeof project.path !== "string") return;
  return {
    projectId: project.projectId,
    path: project.path,
    temporary: project.temporary === true,
    name: typeof project.name === "string" ? project.name : project.path,
    loaded: true,
    file_count: typeof project.file_count === "number" ? project.file_count : 0,
    quality_rule_counts: read_quality_rule_counts(project.quality_rule_counts),
    settings: is_json_record(project.settings) ? read_project_settings(project.settings) : null,
  };
}

/** 一个打开周期的任务镜像、缓存失效和页面状态。 */
export class ProjectStore {
  readonly batch_task = createBatchTaskSnapshotStore();
  readonly projectChange = createProjectChangeSignalStore();
  readonly translationExport = createTranslationExportStore();
  readonly qualityStatistics: ReturnType<typeof createQualityRuleStatisticsStore>;
  translationStats: ProjectTranslationStats | null = null;
  readonly pageSnapshots = new Map<
    "files" | "prompts" | "knowledge" | "proofreading" | `quality:${keyof QualityRuleCounts}`,
    { seq?: number; data: unknown }
  >(); // 页面查询快照与筛选、选区同属工程打开周期。
  readonly pageUi = new Map<ProjectSessionUiStateKey, unknown>(); // 卸载工作区时保留轻量页面状态。
  private active_route: RouteId = "agent";
  private readonly route_listeners = new Set<() => void>();
  readonly agentChat: AgentChatStore; // 前台卸载后仍接收事件，直到工程关闭。
  private readonly applied = new Set<string>(); // HTTP 写回与 SSE 可能报告同一次提交。

  public snapshot: OpenProjectSnapshot; // 注册表只替换公共快照，保留订阅中的 Store。

  /** 为本次工程打开周期绑定对话和统计请求。 */
  constructor(snapshot: OpenProjectSnapshot, on_agent_error: AgentErrorHandler = () => {}) {
    this.snapshot = snapshot;
    this.agentChat = new AgentChatStore(window.localStorage, on_agent_error, snapshot.projectId);
    const request = createProjectFetch(snapshot.projectId);
    this.qualityStatistics = createQualityRuleStatisticsStore((rule_key) =>
      request("/api/quality/statistics/view", { rule_key }),
    );
    this.qualityStatistics.reset(snapshot.path);
  }

  /** 仅向当前工程的路由订阅者发布页面切换。 */
  public readonly subscribe_route = (listener: () => void): (() => void) => {
    this.route_listeners.add(listener);
    return () => {
      this.route_listeners.delete(listener);
    };
  };

  /** 工作区重挂载时恢复上次选择的页面。 */
  public readonly get_active_route = (): RouteId => this.active_route;

  /** 切换工程内当前页面，回到对话时同步关闭已展开的功能页。 */
  public select_route(route: RouteId): void {
    if (this.active_route === route) return;
    this.active_route = route;
    for (const listener of this.route_listeners) listener();
  }

  /** 启停响应和 SSE 都通过当前工程的任务镜像写入口。 */
  public readonly update_task = (payload: Record<string, unknown>): void => {
    const accepted_run_id = typeof payload["run_id"] === "string" ? payload["run_id"] : undefined;
    this.batch_task.applySnapshot(read_batch_task_list_snapshot(payload), accepted_run_id);
  };

  /** 各工程独立消化写回，只发布一次失效信号。 */
  public apply_event(event: ProjectChangeEventForState): boolean {
    if (event.projectId !== this.snapshot.projectId || this.applied.has(event.eventId))
      return false;
    this.applied.add(event.eventId);
    if (this.applied.size > RECENT_EVENTS) this.applied.delete(this.applied.values().next().value!);
    this.publish_change({ ...event, applied: true });
    return true;
  }

  /** 实时写入和断线补读共用统计失效范围。 */
  public publish_change(result: ProjectChangeApplyResult): void {
    if (result.updatedSections.some((section) => section === "items" || section === "project"))
      this.translationStats = null;
    this.qualityStatistics.applyInvalidation(
      resolveQualityRuleStatisticsInvalidationScope([result]),
    );
    this.projectChange.applySnapshot({
      seq: this.projectChange.getSnapshot().seq + 1,
      updated_sections: result.updatedSections,
      reason: result.source,
      results: [result],
    });
  }

  /** 工程关闭、搬迁或应用卸载时释放本周期持有的采样定时器与 Agent 会话。 */
  public dispose(): void {
    this.batch_task.dispose();
    this.agentChat.dispose();
  }
}

/** 工程列表刷新时保留仍处于同一打开周期的 Store。 */
export class ProjectStoreRegistry {
  private stores = new Map<string, ProjectStore>();
  private on_agent_error: AgentErrorHandler;
  private readonly handle_agent_error: AgentErrorHandler = (error, kind) => {
    this.on_agent_error(error, kind);
  };

  /** 各工程共用应用级错误反馈入口。 */
  constructor(on_agent_error: AgentErrorHandler = () => {}) {
    this.on_agent_error = on_agent_error;
  }

  /** 更新应用级错误反馈处理器，已有与新建工程共同生效。 */
  public set_agent_error_handler(handler: AgentErrorHandler): void {
    this.on_agent_error = handler;
  }

  /** 应用卸载时释放全部工程的运行态与订阅。 */
  public dispose(): void {
    for (const store of this.stores.values()) store.dispose();
    this.stores.clear();
  }

  /** 按工程打开周期定位运行态。 */
  public get(projectId: string): ProjectStore | undefined {
    return this.stores.get(projectId);
  }
  /** 返回当前打开顺序，供工作区与侧栏统一消费。 */
  public values(): ProjectStore[] {
    return [...this.stores.values()];
  }

  /** 只有完整工程列表能决定哪些打开周期已经结束。 */
  public replace(payload: unknown): void {
    if (!is_json_record(payload) || !Array.isArray(payload.projects))
      throw new TypeError("Invalid open project list.");
    const loaded = new Set<string>();
    for (const value of payload.projects) {
      const store = this.update(value);
      if (store) loaded.add(store.snapshot.projectId);
    }
    for (const [id, store] of this.stores) {
      if (loaded.has(id)) continue;
      store.dispose();
      this.stores.delete(id);
    }
  }

  /** 单工程补读只更新公共快照，页面和高频 Store 继续使用原实例。 */
  public update(payload: unknown): ProjectStore | undefined {
    if (!is_json_record(payload)) return;
    const snapshot = read_open_project_snapshot(payload);
    if (snapshot !== undefined) return this.apply_snapshot(snapshot, payload);
  }

  /** 工程搬迁沿用列表位置和用户输入。缓存及上传任务归旧周期释放。 */
  public replace_relocated_project(
    previous_id: string,
    payload: unknown,
  ): ProjectStore | undefined {
    if (!is_json_record(payload)) return;
    const snapshot = read_open_project_snapshot(payload);
    if (snapshot === undefined) return;
    const previous = this.stores.get(previous_id);
    if (previous === undefined || snapshot.projectId === previous_id)
      return this.apply_snapshot(snapshot, payload);

    const store = new ProjectStore(snapshot, this.handle_agent_error);
    store.select_route(previous.get_active_route());
    previous.agentChat.get_input().draft.copy_to(store.agentChat.get_input().draft);
    this.start_session(store, payload);
    previous.dispose(); // 先交接草稿和已完成附件，再取消旧周期的在途上传。
    this.stores = new Map(
      [...this.stores].map(([id, current]) =>
        id === previous_id ? [snapshot.projectId, store] : [id, current],
      ),
    );
    return store;
  }

  /** 用生命周期回执初始化运行态，后续更新由工程订阅接管。 */
  private start_session(store: ProjectStore, receipt: JsonRecord): void {
    if (receipt.batch_tasks !== undefined) store.update_task(receipt);
    if (is_json_record(receipt.translation_stats))
      store.translationStats = receipt.translation_stats as ProjectTranslationStats;
    store.agentChat.connect(
      is_json_record(receipt.agent_snapshot)
        ? (receipt.agent_snapshot as AgentChatSnapshot)
        : undefined,
    );
  }

  /** 同一周期只刷新快照，首次登记才建立 Agent 连接。 */
  private apply_snapshot(snapshot: OpenProjectSnapshot, payload: JsonRecord): ProjectStore {
    const previous = this.stores.get(snapshot.projectId);
    if (previous !== undefined) {
      previous.snapshot = snapshot;
      if (payload.batch_tasks !== undefined) previous.update_task(payload);
      return previous;
    }
    const store = new ProjectStore(snapshot, this.handle_agent_error);
    this.start_session(store, payload);
    this.stores.set(snapshot.projectId, store);
    return store;
  }
}
