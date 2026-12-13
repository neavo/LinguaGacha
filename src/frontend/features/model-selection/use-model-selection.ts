import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useEffectEvent, useReducer, useRef, useState } from "react";

import {
  normalize_model_selection,
  type LlmSelectionTarget,
  type ModelThinkingLevel,
} from "@domain/model";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useModelCatalogRevision } from "@frontend/app/state/model-catalog-store";
import { api_fetch, api_get } from "@frontend/app/desktop/desktop-api";
import { useI18n } from "@frontend/app/locale/locale-context";
import { confirm_antigravity_risk, should_confirm_antigravity_risk } from "./antigravity-risk";
import {
  type ModelSelectionChange,
  type ModelSelectionOption,
  type ModelSelectionSnapshot,
} from "@shared/model-selection";

/** 页面内模型选择及所选模型思考配置的公开状态与唯一写命令。 */
export type ModelSelectionController = {
  snapshot: ModelSelectionSnapshot;
  agent_thinking_level?: ModelThinkingLevel; // 已有对话覆写主控思考等级，避免改写全局模型表污染子用途
  loading: boolean;
  updating: boolean;
  select_model: (change: ModelSelectionChange) => Promise<void>;
};

// 首次选模快照返回前的空占位状态。
const EMPTY_SNAPSHOT: ModelSelectionSnapshot = {
  model_selection: normalize_model_selection({}),
  models: [],
  search_models: [],
  providers: [],
};

const listeners = new Set<() => void>();

/** 通知活跃页面补读配置，跳过已收到保存结果的提交方。 */
export function invalidate_model_selection(source?: () => void): void {
  for (const refresh of listeners) {
    if (refresh !== source) refresh();
  }
}

/** 保活页面再次激活时读取最新设置，保存晚于激活查询完成时再补读。 */
export function useModelSelection(active = true): ModelSelectionController {
  const [revision, refresh_selection] = useReducer((value: number) => value + 1, 0);
  const { t } = useI18n();
  const runtime_idle = useRuntimeSnapshot().owner === null; // 共享运行占用变化后刷新配置快照
  const catalog_revision = useModelCatalogRevision();
  const [snapshot, set_snapshot] = useState<ModelSelectionSnapshot>(EMPTY_SNAPSHOT);
  const [loading, set_loading] = useState(true);
  const [updating, set_updating] = useState(false);
  const read_id = useRef(0); // 卸载、刷新及新写入都会使此前的查询失效。
  const saving = useRef<Promise<void> | null>(null); // 同帧点击共用写锁，目录刷新等待保存结束。
  const report_load_error = useEffectEvent((error: unknown) =>
    push_error_toast(t("app.feedback.load_failed"), error),
  );

  useEffect(() => {
    if (!active) return;
    listeners.add(refresh_selection);
    const id = read_id.current;
    const is_active = (): boolean => id === read_id.current;
    /** 保存期间收到的刷新请求要等写入完成后再查询。 */
    async function refresh() {
      await saving.current;
      if (!is_active()) return;
      try {
        const next = await api_get<ModelSelectionSnapshot>("/api/models/selection");
        if (is_active()) set_snapshot(next);
      } catch (error) {
        if (is_active()) report_load_error(error);
      } finally {
        if (is_active()) set_loading(false);
      }
    }
    void refresh();
    return () => {
      listeners.delete(refresh_selection);
      read_id.current += 1; // 停用或卸载后丢弃在途查询。
    };
  }, [active, runtime_idle, catalog_revision, revision]);

  /** 同帧只提交一次，保存结果优先于此前发起的查询。 */
  const select_model = useCallback(
    async (change: ModelSelectionChange): Promise<void> => {
      if (saving.current) return;
      const level = "thinking_level" in change ? change.thinking_level : undefined;
      const model =
        change.target === "agent_search" || change.entry_id === null
          ? undefined
          : snapshot.models.find((item) => item.id === change.entry_id);
      // 目标选择与思考等级均未变化时跳过无意义写盘。
      if (
        snapshot.model_selection[change.target] === change.entry_id &&
        (level === undefined || model?.thinking_level === level)
      )
        return;

      // 仅针对 LLM 用途槽：从非 Antigravity 切入 Antigravity 前先由用户确认风险。
      if (change.target !== "agent_search") {
        const current_id = snapshot.model_selection[change.target];
        const current_model =
          current_id === null ? undefined : snapshot.models.find((item) => item.id === current_id);
        if (
          should_confirm_antigravity_risk(current_model?.provider_id, model?.provider_id) &&
          !(await confirm_antigravity_risk())
        )
          return;
        if (saving.current) return; // 等待确认期间若有其他提交进入写锁，放弃本次写入。
      }

      ++read_id.current; // 阻止较早发起的刷新请求在写入后回写旧快照。
      set_updating(true);
      saving.current = api_fetch<ModelSelectionSnapshot>("/api/models/select", change)
        .then((next) => {
          set_snapshot(next);
          invalidate_model_selection(refresh_selection);
        })
        .catch((error: unknown) => {
          push_error_toast(t("app.feedback.save_failed"), error);
        });
      try {
        await saving.current;
      } finally {
        saving.current = null;
        set_updating(false);
        set_loading(false);
      }
    },
    [snapshot, t],
  );

  return {
    snapshot,
    loading,
    updating,
    select_model,
  };
}

/** 从公开快照读取用途生效模型；可跟随用途未指定时回退主控模型，失效选择不伪造回退项。 */
export function read_selected_model(
  controller: ModelSelectionController,
  usage: LlmSelectionTarget,
): ModelSelectionOption | null {
  const selection = controller.snapshot.model_selection;
  const selected_id = selection[usage] ?? selection.agent;
  const model = controller.snapshot.models.find((item) => item.id === selected_id);
  if (!model) return null;
  // 只有主控使用对话等级，固定到同一模型的其他用途仍读全局等级。
  return usage === "agent" && controller.agent_thinking_level !== undefined
    ? { ...model, thinking_level: controller.agent_thinking_level }
    : model;
}
