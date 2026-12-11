import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import {
  normalize_model_selection,
  type LlmSelectionTarget,
  type ModelThinkingLevel,
} from "@domain/model";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import {
  has_antigravity_in_selection,
  sync_antigravity_slot_selected,
} from "@frontend/app/state/model-auth-store";
import { useModelCatalogRevision } from "@frontend/app/state/model-catalog-store";
import { api_fetch, api_get } from "@frontend/app/desktop/desktop-api";
import { useI18n } from "@frontend/app/locale/locale-context";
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

/** 页面生命周期内唯一拥有模型控制 query 与 command，不进入全局运行态。 */
export function useModelSelection(): ModelSelectionController {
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

  // 运行态空闲切换或目录修订更新时刷新快照；先等待在途写入结束，并用 read_id 屏蔽迟到回包。
  useEffect(() => {
    let cancelled = false;
    const id = ++read_id.current;
    const is_active = (): boolean => !cancelled && id === read_id.current;
    async function refresh() {
      await saving.current;
      if (!is_active()) return;
      try {
        const next = await api_get<ModelSelectionSnapshot>("/api/models/selection");
        if (is_active()) {
          sync_antigravity_slot_selected(
            has_antigravity_in_selection(next.model_selection, next.models),
          );
          set_snapshot(next);
        }
      } catch (error) {
        if (is_active()) report_load_error(error);
      } finally {
        if (is_active()) set_loading(false);
      }
    }
    void refresh();
    return () => {
      cancelled = true;
    };
  }, [runtime_idle, catalog_revision]);

  /** 提交模型或思考等级变更；在途互斥锁防止同帧重复提交，并递增 read_id 废止更早查询。 */
  const select_model = useCallback(
    async (change: ModelSelectionChange): Promise<void> => {
      if (saving.current) return;
      const level = "thinking_level" in change ? change.thinking_level : undefined;
      const model = snapshot.models.find((item) => item.id === change.entry_id);
      // 目标选择与思考等级均未变化时跳过无意义写盘。
      if (
        snapshot.model_selection[change.target] === change.entry_id &&
        (level === undefined || model?.thinking_level === level)
      )
        return;

      ++read_id.current; // 阻止较早发起的刷新请求在写入后回写旧快照。
      set_updating(true);
      saving.current = api_fetch<ModelSelectionSnapshot>("/api/models/select", change)
        .then((next) => {
          sync_antigravity_slot_selected(
            has_antigravity_in_selection(next.model_selection, next.models),
          );
          set_snapshot(next);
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
  return controller.snapshot.models.find((model) => model.id === selected_id) ?? null;
}
