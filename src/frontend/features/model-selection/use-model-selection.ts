import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import { normalize_model_selection, type LlmSelectionTarget } from "@domain/model";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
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
  loading: boolean;
  updating: boolean;
  select_model: (change: ModelSelectionChange) => Promise<void>;
};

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

  useEffect(() => {
    const id = ++read_id.current;
    async function refresh() {
      await saving.current;
      if (id !== read_id.current) return;
      try {
        const next = await api_get<ModelSelectionSnapshot>("/api/models/selection");
        if (id === read_id.current) set_snapshot(next);
      } catch (error) {
        if (id === read_id.current) report_load_error(error);
      } finally {
        if (id === read_id.current) set_loading(false);
      }
    }
    void refresh();
    return () => {
      ++read_id.current;
    };
  }, [runtime_idle, catalog_revision]);

  const select_model = useCallback(
    async (change: ModelSelectionChange): Promise<void> => {
      if (saving.current) return;
      const level = "thinking_level" in change ? change.thinking_level : undefined;
      const model = snapshot.models.find((item) => item.id === change.model_id);
      if (
        snapshot.model_selection[change.target] === change.model_id &&
        (level === undefined || model?.thinking_level === level)
      )
        return;

      ++read_id.current;
      set_updating(true);
      saving.current = api_fetch<ModelSelectionSnapshot>("/api/models/select", change)
        .then(set_snapshot)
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
