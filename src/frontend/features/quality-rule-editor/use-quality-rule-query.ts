import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDesktopState, useProjectChangeSignal } from "@frontend/app/state/use-desktop-state";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import { createQualityRuleApi } from "@frontend/features/quality-rule-editor/quality-rule-api-client";
import { useProjectFetch } from "@frontend/app/state/use-project-fetch";
import type { QualityRuleKind } from "@domain/quality";
import type { QualityRuleSlice } from "@shared/quality/quality-rule-state";

export type QualityRuleQueryStatus = "idle" | "loading" | "ready" | "error";
type QueryState<TSlice> =
  | { status: "ready"; slice: TSlice }
  | { status: "idle" | "loading" | "error" };
type UseQualityRuleQueryArgs<TType extends QualityRuleKind, TSlice> = {
  rule_type: TType;
  project_path: string;
  session_ready: boolean;
  default_slice: TSlice;
  normalize_slice: (slice: QualityRuleSlice<TType>, section_revision: number) => TSlice;
  on_load_error: (error: unknown) => void;
};
const QUALITY_RULE_REFRESH_SECTIONS = ["quality"] as const;

/** 规则查询统一拥有首次加载、已有快照刷新、重试与项目身份隔离。 */
export function useQualityRuleQuery<TType extends QualityRuleKind, TSlice>(
  args: UseQualityRuleQueryArgs<TType, TSlice>,
): {
  quality_slice: TSlice;
  quality_status: QualityRuleQueryStatus;
  reload_quality_rule_snapshot: () => void;
  refresh_quality_rule_snapshot: () => Promise<TSlice>;
} {
  const api_fetch = useProjectFetch();
  const { read_quality_rule_snapshot } = useMemo(
    () => createQualityRuleApi(api_fetch),
    [api_fetch],
  );
  const { rule_type, project_path, session_ready, default_slice, normalize_slice, on_load_error } =
    args;
  const project_change_signal = useProjectChangeSignal();
  const change_seq = resolveProjectChangeSeqForSections(
    project_change_signal,
    QUALITY_RULE_REFRESH_SECTIONS,
  );
  const cache = useDesktopState().active_project?.pageSnapshots;
  const key = `quality:${rule_type}` as const;
  const query_enabled = project_path !== "" && session_ready;
  const initial = useMemo((): {
    cached_seq: number | undefined;
    initial_state: QueryState<TSlice>;
  } => {
    const entry = project_path !== "" && session_ready ? cache?.get(key) : undefined;
    return {
      cached_seq: entry?.seq,
      initial_state: entry ? { status: "ready", slice: entry.data as TSlice } : { status: "idle" },
    };
  }, [cache, key, project_path, session_ready]);
  const [scoped_state, set_scoped_state] = useState(() => ({
    project_path,
    rule_type,
    session_ready,
    cache,
    state: initial.initial_state,
  }));

  let state = scoped_state.state;
  if (
    scoped_state.project_path !== project_path ||
    scoped_state.rule_type !== rule_type ||
    scoped_state.session_ready !== session_ready ||
    scoped_state.cache !== cache
  ) {
    state = initial.initial_state;
    set_scoped_state({
      project_path,
      rule_type,
      session_ready,
      cache,
      state: initial.initial_state,
    });
  }

  const state_ref = useRef(state); // 异步重试读取当前成功快照，保持刷新入口稳定。
  const request_token_ref = useRef(0); // 请求、项目切换与卸载共用失效世代。
  const loaded_seq_ref = useRef<number | undefined>(initial.cached_seq); // 记录上次已刷新信号，后台保活时延后到切回再补刷。
  /** 同步 React 展示与异步入口读取的当前状态。 */
  const apply_state = useCallback((next: QueryState<TSlice>): void => {
    state_ref.current = next;
    set_scoped_state((current) => ({ ...current, state: next }));
  }, []);

  useLayoutEffect(() => {
    request_token_ref.current += 1;
    loaded_seq_ref.current = initial.cached_seq;
    state_ref.current = initial.initial_state;
  }, [initial]);

  /** 显式刷新向调用方返回快照或当前请求的错误。 */
  const refresh_quality_rule_snapshot = useCallback(async (): Promise<TSlice> => {
    const token = ++request_token_ref.current;
    const previous = state_ref.current;
    if (!query_enabled) {
      apply_state({ status: "idle" });
      return default_slice;
    }
    if (previous.status !== "ready") apply_state({ status: "loading" });
    try {
      const response = await read_quality_rule_snapshot(rule_type);
      if (token === request_token_ref.current && response.projectPath === project_path) {
        const slice = normalize_slice(response.qualityRule, response.sectionRevisions.quality ?? 0);
        cache?.set(key, { seq: change_seq, data: slice });
        apply_state({ status: "ready", slice });
        return slice;
      }
    } catch (error) {
      if (token === request_token_ref.current) {
        if (previous.status !== "ready") apply_state({ status: "error" });
        throw error;
      }
      // 已失效请求的失败随其项目或查询世代一起结束。
    }
    return state_ref.current.status === "ready" ? state_ref.current.slice : default_slice;
  }, [
    cache,
    key,
    change_seq,
    apply_state,
    default_slice,
    normalize_slice,
    project_path,
    query_enabled,
    read_quality_rule_snapshot,
    rule_type,
  ]);

  /** 页面重试和事件重查共用通知策略。 */
  const reload_quality_rule_snapshot = useCallback((): void => {
    const request = refresh_quality_rule_snapshot();
    const token = request_token_ref.current;
    void request.catch((error: unknown) => {
      // 当前请求失败由操作入口通知，旧世代不能向新工程弹出错误。
      if (token === request_token_ref.current) on_load_error(error);
    });
  }, [on_load_error, refresh_quality_rule_snapshot]);

  useEffect(() => {
    if (!query_enabled) return;
    if (loaded_seq_ref.current === change_seq && state_ref.current.status !== "idle") return;
    loaded_seq_ref.current = change_seq;
    reload_quality_rule_snapshot();
  }, [query_enabled, reload_quality_rule_snapshot, change_seq]);

  useEffect(() => {
    return () => {
      request_token_ref.current += 1;
    };
  }, []);

  return {
    quality_slice: state.status === "ready" ? state.slice : default_slice,
    quality_status: state.status,
    reload_quality_rule_snapshot,
    refresh_quality_rule_snapshot,
  };
}
