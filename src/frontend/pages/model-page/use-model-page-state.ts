import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api_fetch, api_get } from "@frontend/app/desktop/desktop-api";
import type { ChatGPTAuthSnapshot } from "@shared/model-auth";
import { apply_model_auth_snapshot } from "@frontend/app/state/model-auth-store";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useModelCatalogRevision } from "@frontend/app/state/model-catalog-store";

import { useI18n } from "@frontend/app/locale/locale-context";
import type {
  ModelCategorySnapshot,
  ModelConfirmState,
  ModelDialogState,
} from "@frontend/pages/model-page/types";
import { normalize_model_agent_config } from "@domain/model-agent";
import { MODEL_GROUPS, type ProviderCatalogEntry, type ModelProviderId } from "@domain/model";
import { MODEL_GROUP_TITLE_KEY } from "@frontend/features/model-selection/model-selection-meta";

import type {
  ModelProvidersResponse,
  ModelCopyResponse,
  ModelEntrySnapshot,
  ModelPageSnapshot,
  ModelPageSnapshotResponse,
  ModelPatch,
  ModelTestResponse,
} from "@shared/model-page";

type UseModelPageStateResult = {
  providers: readonly ProviderCatalogEntry[];
  load_status: "loading" | "ready" | "error";
  refresh_snapshot: () => Promise<void>;
  snapshot: ModelPageSnapshot;
  grouped_categories: ModelCategorySnapshot[];
  readonly: boolean;
  test_disabled: boolean;
  auth_disabled: boolean;
  dialog_state: ModelDialogState;
  confirm_state: ModelConfirmState;
  active_dialog_model: ModelEntrySnapshot | null;
  request_add_model: (provider: ModelProviderId) => Promise<boolean>;
  request_copy_model: (config_id: string) => Promise<void>;
  request_delete_model: (config_id: string) => void;
  request_reset_model: (config_id: string) => void;
  request_logout: () => void;
  request_reorder_models: (ordered_model_ids: string[]) => Promise<void>;
  update_model_patch: (config_id: string, patch: ModelPatch) => Promise<boolean>;
  request_test_model: (config_id: string) => Promise<void>;
  open_dialog: (kind: Exclude<ModelDialogState["kind"], null>, config_id: string) => void;
  close_dialog: () => void;
  confirm_dialog: () => Promise<void>;
  close_confirm: () => void;
};

const EMPTY_SNAPSHOT: ModelPageSnapshot = {
  models: [],
};

/** 模型配置弹窗关闭时清空目标模型。 */
function close_dialog_state(): ModelDialogState {
  return {
    kind: null,
    config_id: null,
  };
}

/** 确认流程结束时释放待确认操作和模型。 */
function close_confirm_state(): ModelConfirmState {
  return {
    kind: null,
    config_id: null,
  };
}

/** 按稳定模型 ID 读取当前配置目标。 */
function find_model(
  snapshot: ModelPageSnapshot,
  config_id: string | null,
): ModelEntrySnapshot | null {
  if (config_id === null || config_id === "") {
    return null;
  } else {
    return snapshot.models.find((model) => model.id === config_id) ?? null;
  }
}

/** 保留现有嵌套设置，只合并本次编辑的字段。 */
function merge_model_patch(
  model: ModelEntrySnapshot,
  { agent, request, threshold, thinking, generation, ...fields }: ModelPatch,
): ModelEntrySnapshot {
  return {
    ...model,
    ...fields,
    ...(fields.model_id === undefined ? {} : { available_thinking_levels: [] }),
    ...(agent === undefined
      ? {}
      : { agent: normalize_model_agent_config({ ...model.agent, ...agent }).config }),
    ...(request === undefined ? {} : { request: { ...model.request, ...request } }),
    ...(threshold === undefined ? {} : { threshold: { ...model.threshold, ...threshold } }),
    ...(thinking === undefined ? {} : { thinking: { ...model.thinking, ...thinking } }),
    ...(generation === undefined ? {} : { generation: { ...model.generation, ...generation } }),
  };
}

/**
 * 应用局部变更并返回稳定状态。
 */
function apply_model_patch(
  snapshot: ModelPageSnapshot,
  config_id: string,
  patch: ModelPatch,
): ModelPageSnapshot {
  return {
    ...snapshot,
    models: snapshot.models.map((model) =>
      model.id === config_id ? merge_model_patch(model, patch) : model,
    ),
  };
}

/** 持有模型页 query、乐观更新与对话框状态，后端仍是模型事实唯一来源。 */
export function useModelPageState(): UseModelPageStateResult {
  const { t } = useI18n();
  const catalog_revision = useModelCatalogRevision();

  const runtime_snapshot = useRuntimeSnapshot();
  const [snapshot, set_snapshot] = useState<ModelPageSnapshot>(EMPTY_SNAPSHOT);
  const [load_status, set_load_status] = useState<"loading" | "ready" | "error">("loading");
  const [providers, set_providers] = useState<readonly ProviderCatalogEntry[]>([]);
  // 并发刷新共享目录请求，失败后允许重试。
  const providers_request = useRef<Promise<ModelProvidersResponse> | null>(null);
  const loaded_ref = useRef(false); // 稳定刷新闭包据此区分首刷和已有快照。
  const load_request_ref = useRef(0); // 重试与卸载使旧查询失效。
  const [is_action_running, set_is_action_running] = useState(false);
  const [is_testing, set_is_testing] = useState(false);
  const [dialog_state, set_dialog_state] = useState<ModelDialogState>(close_dialog_state());
  const [confirm_state, set_confirm_state] = useState<ModelConfirmState>(close_confirm_state());
  const snapshot_ref = useRef<ModelPageSnapshot>(snapshot);
  const patch_request_seed_ref = useRef(0);
  const latest_patch_request_id_by_model_ref = useRef<Record<string, number>>({});

  useEffect(() => {
    snapshot_ref.current = snapshot;
  }, [snapshot]);

  /** 首刷失败进入恢复界面，已有模型刷新失败时保留快照。 */
  const refresh_snapshot = useCallback(async (): Promise<void> => {
    const token = ++load_request_ref.current;
    if (!loaded_ref.current) set_load_status("loading");
    try {
      providers_request.current ??= api_get<ModelProvidersResponse>("/api/models/providers").catch(
        (error) => {
          providers_request.current = null;
          throw error;
        },
      );
      const [payload, catalog] = await Promise.all([
        api_fetch<ModelPageSnapshotResponse>("/api/models/snapshot", {}),
        providers_request.current,
      ]);
      const next_snapshot = payload.snapshot;
      if (token !== load_request_ref.current) return;
      set_providers(catalog.providers);
      snapshot_ref.current = next_snapshot;
      set_snapshot(next_snapshot);
      loaded_ref.current = true;
      set_load_status("ready");
    } catch (error) {
      if (token !== load_request_ref.current) return;
      push_error_toast(t("app.feedback.refresh_failed"), error);
      if (!loaded_ref.current) set_load_status("error");
    }
  }, [t]);

  useEffect(() => {
    void refresh_snapshot();
    return () => {
      load_request_ref.current += 1;
    };
  }, [refresh_snapshot, catalog_revision]);

  const grouped_categories = useMemo<ModelCategorySnapshot[]>(() => {
    return MODEL_GROUPS.map((group) => {
      return {
        group,
        title: t(MODEL_GROUP_TITLE_KEY[group]),
        description: t(`model_page.category.${group}.description`),
        accent_color: `var(--model-page-accent-${group})`,

        models: snapshot.models.filter((model) => model.group === group),
      };
    });
  }, [snapshot.models, t]);

  const active_dialog_model = useMemo(() => {
    return find_model(snapshot, dialog_state.config_id);
  }, [dialog_state.config_id, snapshot]);

  const readonly = load_status !== "ready" || is_action_running; // 首次快照到达前，配置写入口与页面控件共用锁。
  const test_disabled =
    runtime_snapshot.global?.modelTest === true || is_testing || is_action_running;
  const auth_disabled = test_disabled || runtime_snapshot.owner !== null;

  /**
   * 提交模型字段修改并同步后端快照。
   * 只有本次回包仍是该模型最新写入时才返回 `true`，需要据此关闭编辑入口的调用者必须检查结果。
   */
  const update_model_patch = useCallback(
    async (config_id: string, patch: ModelPatch): Promise<boolean> => {
      if (config_id === "") {
        return false;
      }

      const previous_snapshot = snapshot_ref.current;
      const optimistic_snapshot = apply_model_patch(previous_snapshot, config_id, patch);
      patch_request_seed_ref.current += 1;
      const request_id = patch_request_seed_ref.current;
      latest_patch_request_id_by_model_ref.current[config_id] = request_id;

      set_snapshot(optimistic_snapshot);

      try {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/update", {
          model_id: config_id,
          patch,
        });
        const next_snapshot = payload.snapshot;
        if (latest_patch_request_id_by_model_ref.current[config_id] !== request_id) {
          return false;
        }
        set_snapshot(next_snapshot);
        return true;
      } catch (error) {
        if (latest_patch_request_id_by_model_ref.current[config_id] === request_id) {
          push_error_toast(t("app.feedback.save_failed"), error);
          void refresh_snapshot();
        }
        return false;
      }
    },
    [refresh_snapshot, t],
  );

  /** 按所选供应商创建模型配置，成功后关闭选择入口。 */
  const request_add_model = useCallback(
    async (provider: ModelProviderId): Promise<boolean> => {
      if (readonly) {
        return false;
      }

      set_is_action_running(true);

      try {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/add", {
          provider,
        });
        set_snapshot(payload.snapshot);
        return true;
      } catch (error) {
        push_error_toast(t("app.feedback.create_failed"), error);
        return false;
      } finally {
        set_is_action_running(false);
      }
    },
    [readonly, t],
  );

  /** 用服务端返回的副本身份读取避重后的名称。 */
  const request_copy_model = useCallback(
    async (config_id: string): Promise<void> => {
      if (readonly) return;
      set_is_action_running(true);
      try {
        const payload = await api_fetch<ModelCopyResponse>("/api/models/copy", {
          model_id: config_id,
        });
        const next_snapshot = payload.snapshot;
        const copied_model = find_model(next_snapshot, payload.copied_model_id)!;
        set_snapshot(next_snapshot);
        push_toast(
          "success",
          t("model_page.feedback.copy_success", {
            NAME: copied_model.name,
          }),
        );
      } catch (error) {
        push_error_toast(t("app.feedback.copy_failed"), error);
      } finally {
        set_is_action_running(false);
      }
    },
    [readonly, t],
  );

  /** 删除最后一个自定义模型时直接提示，其他删除操作需确认。 */
  const request_delete_model = useCallback(
    (config_id: string): void => {
      if (readonly) {
        return;
      }

      const model = find_model(snapshot_ref.current, config_id);
      if (model === null) {
        return;
      }

      if (model.group === "preset") return;
      if (
        !snapshot_ref.current.models.some(
          (entry) => entry.id !== config_id && entry.group === "custom",
        )
      ) {
        push_toast("warning", t("model_page.feedback.delete_last_one"));
      } else {
        set_confirm_state({
          kind: "delete",
          config_id,
        });
      }
    },
    [readonly, t],
  );

  /** 记录模型预设恢复目标供确认。 */
  const request_reset_model = useCallback(
    (config_id: string): void => {
      if (readonly) {
        return;
      }

      set_confirm_state({
        kind: "reset",
        config_id,
      });
    },
    [readonly],
  );

  /** 账户退出由页面持有确认状态，菜单关闭后确认框继续存在。 */
  const request_logout = useCallback((): void => {
    if (!auth_disabled) set_confirm_state({ kind: "logout", config_id: null });
  }, [auth_disabled]);

  /** 拖动预览由 `useReorder` 持有，保存成功后才替换页面快照。 */
  const request_reorder_models = useCallback(
    async (ordered_model_ids: string[]): Promise<void> => {
      if (readonly) {
        return;
      }

      set_is_action_running(true);

      try {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/reorder", {
          ordered_model_ids,
        });
        set_snapshot(payload.snapshot);
      } catch (error) {
        push_error_toast(t("app.feedback.save_failed"), error);
      } finally {
        set_is_action_running(false);
      }
    },
    [readonly, t],
  );

  /** 执行连接测试并展示服务端测试结果。 */
  const request_test_model = useCallback(
    async (config_id: string): Promise<void> => {
      if (test_disabled) {
        return;
      }

      set_is_testing(true);

      try {
        const result = await api_fetch<ModelTestResponse>("/api/models/test", {
          model_id: config_id,
        });
        if (result.success) {
          push_toast("success", result.result_msg);
        } else {
          push_error_toast(t("model_page.feedback.test_failed"), result.result_msg);
        }
      } catch (error) {
        push_error_toast(t("model_page.feedback.test_failed"), error);
      } finally {
        set_is_testing(false);
      }
    },
    [test_disabled, t],
  );

  /** 打开指定模型的配置面板。 */
  function open_dialog(kind: Exclude<ModelDialogState["kind"], null>, config_id: string): void {
    set_dialog_state({
      kind,
      config_id,
    });
  }

  /** 配置编辑结束后清空弹窗目标。 */
  function close_dialog(): void {
    set_dialog_state(close_dialog_state());
  }

  /** 页面确认后执行删除、重置或账户退出，共用提交互斥与错误反馈。 */
  const confirm_dialog = useCallback(async (): Promise<void> => {
    const current_confirm_state = confirm_state;
    set_confirm_state(close_confirm_state());

    if (current_confirm_state.kind === null) {
      return;
    }
    if (readonly || (current_confirm_state.kind === "logout" && auth_disabled)) {
      return;
    }

    set_is_action_running(true);

    try {
      if (current_confirm_state.kind === "logout") {
        const payload = await api_fetch<{
          snapshot: ChatGPTAuthSnapshot;
        }>("/api/models/auth/logout", {});
        apply_model_auth_snapshot(payload.snapshot);
      } else if (current_confirm_state.kind === "delete") {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/delete", {
          model_id: current_confirm_state.config_id,
        });
        set_snapshot(payload.snapshot);
        if (dialog_state.config_id === current_confirm_state.config_id) {
          set_dialog_state(close_dialog_state());
        }
      } else if (current_confirm_state.kind === "reset") {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/reset-preset", {
          model_id: current_confirm_state.config_id,
        });
        set_snapshot(payload.snapshot);
      }
    } catch (error) {
      push_error_toast(
        t(
          current_confirm_state.kind === "logout"
            ? "app.feedback.model_request_failed"
            : "app.feedback.save_failed",
        ),
        error,
      );
    } finally {
      set_is_action_running(false);
    }
  }, [auth_disabled, confirm_state, dialog_state.config_id, readonly, t]);

  /** 取消当前模型确认流程。 */
  function close_confirm(): void {
    set_confirm_state(close_confirm_state());
  }

  return {
    providers,
    load_status,
    refresh_snapshot,
    snapshot,
    grouped_categories,
    readonly,
    test_disabled,
    auth_disabled,
    dialog_state,
    confirm_state,
    active_dialog_model,
    request_add_model,
    request_copy_model,
    request_delete_model,
    request_reset_model,
    request_logout,
    request_reorder_models,
    update_model_patch,
    request_test_model,
    open_dialog,
    close_dialog,
    confirm_dialog,
    close_confirm,
  };
}
