import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import type { ChatGPTAuthSnapshot } from "@shared/model-auth";
import { apply_model_auth_snapshot } from "@frontend/app/state/model-auth-store";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useModelCatalogRevision } from "@frontend/app/state/model-catalog-store";

import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import type {
  ModelCategorySnapshot,
  ModelConfirmState,
  ModelDialogState,
} from "@frontend/pages/model-page/types";
import { normalize_model_agent_config } from "@domain/model-agent";
import { MODEL_TYPES, type ModelType } from "@domain/model";
import { MODEL_TYPE_TITLE_KEY } from "@frontend/features/model-selection/model-selection-meta";

import type {
  ModelCopyResponse,
  ModelEntrySnapshot,
  ModelPageSnapshot,
  ModelPageSnapshotResponse,
  ModelPatch,
  ModelTestResponse,
} from "@shared/model-page";

type UseModelPageStateResult = {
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
  request_add_model: (model_type: ModelType) => Promise<void>;
  request_copy_model: (model_id: string) => Promise<void>;
  request_delete_model: (model_id: string) => void;
  request_reset_model: (model_id: string) => void;
  request_logout: () => void;
  request_reorder_models: (model_type: ModelType, ordered_model_ids: string[]) => Promise<void>;
  update_model_patch: (model_id: string, patch: ModelPatch) => Promise<boolean>;
  request_test_model: (model_id: string) => Promise<void>;
  open_dialog: (kind: Exclude<ModelDialogState["kind"], null>, model_id: string) => void;
  close_dialog: () => void;
  confirm_dialog: () => Promise<void>;
  close_confirm: () => void;
};

/** 供应商识别色只用于模型分类色条，不进入全局主题语义。 */
const MODEL_CATEGORY_META = {
  PRESET: {
    description_key: "model_page.category.preset.description",
    accent_color: "var(--model-page-accent-preset)",
  },
  CUSTOM_GOOGLE: {
    description_key: "model_page.category.custom_google.description",
    accent_color: "var(--model-page-accent-google)",
  },
  CUSTOM_OPENAI: {
    description_key: "model_page.category.custom_openai.description",
    accent_color: "var(--model-page-accent-openai)",
  },
  CUSTOM_OPENAI_RESPONSES: {
    description_key: "model_page.category.custom_openai_responses.description",
    accent_color: "var(--model-page-accent-openai-responses)",
  },
  CUSTOM_ANTHROPIC: {
    description_key: "model_page.category.custom_anthropic.description",
    accent_color: "var(--model-page-accent-anthropic)",
  },
} as const satisfies Record<ModelType, { description_key: LocaleKey; accent_color: string }>;

const EMPTY_SNAPSHOT: ModelPageSnapshot = {
  models: [],
};

/** 模型配置弹窗关闭时清空目标模型。 */
function close_dialog_state(): ModelDialogState {
  return {
    kind: null,
    model_id: null,
  };
}

/** 确认流程结束时释放待确认操作和模型。 */
function close_confirm_state(): ModelConfirmState {
  return {
    kind: null,
    model_id: null,
  };
}

/** 按稳定模型 ID 读取当前配置目标。 */
function find_model(
  snapshot: ModelPageSnapshot,
  model_id: string | null,
): ModelEntrySnapshot | null {
  if (model_id === null || model_id === "") {
    return null;
  } else {
    return snapshot.models.find((model) => model.id === model_id) ?? null;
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
  model_id: string,
  patch: ModelPatch,
): ModelPageSnapshot {
  return {
    ...snapshot,
    models: snapshot.models.map((model) =>
      model.id === model_id ? merge_model_patch(model, patch) : model,
    ),
  };
}

/** 校验同组完整 ID 集合后重排，并保持其它分类在总列表中的位置。 */
function reorder_snapshot_group(
  snapshot: ModelPageSnapshot,
  model_type: ModelType,
  ordered_model_ids: string[],
): ModelPageSnapshot {
  const group_models = snapshot.models.filter((model) => model.type === model_type);
  if (group_models.length !== ordered_model_ids.length) return snapshot;
  const group_model_map = new Map(group_models.map((model) => [model.id, model]));
  const reordered_group_models: ModelEntrySnapshot[] = [];
  for (const model_id of ordered_model_ids) {
    const model = group_model_map.get(model_id);
    if (model === undefined) return snapshot; // 跨组或重复 ID 会在这一步退出。
    reordered_group_models.push(model);
    group_model_map.delete(model_id);
  }

  let group_index = 0;
  const next_models = snapshot.models.map((model) => {
    if (model.type === model_type) {
      const next_model = reordered_group_models[group_index]!; // 上方已验证分组成员与数量完全一致。
      group_index += 1;
      return next_model;
    } else {
      return model;
    }
  });

  return {
    ...snapshot,
    models: next_models,
  };
}

/** 持有模型页 query、乐观更新与对话框状态，后端仍是模型事实唯一来源。 */
export function useModelPageState(): UseModelPageStateResult {
  const { t } = useI18n();
  const catalog_revision = useModelCatalogRevision();

  const runtime_snapshot = useRuntimeSnapshot();
  const [snapshot, set_snapshot] = useState<ModelPageSnapshot>(EMPTY_SNAPSHOT);
  const [load_status, set_load_status] = useState<"loading" | "ready" | "error">("loading");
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
      const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/snapshot", {});
      const next_snapshot = payload.snapshot;
      if (token !== load_request_ref.current) return;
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
    return MODEL_TYPES.map((model_type) => {
      const category_meta = MODEL_CATEGORY_META[model_type];
      return {
        type: model_type,
        title: t(MODEL_TYPE_TITLE_KEY[model_type]),
        description: t(category_meta.description_key),
        accent_color: category_meta.accent_color,
        can_add: model_type !== "PRESET",
        models: snapshot.models.filter((model) => model.type === model_type),
      };
    });
  }, [snapshot.models, t]);

  const active_dialog_model = useMemo(() => {
    return find_model(snapshot, dialog_state.model_id);
  }, [dialog_state.model_id, snapshot]);

  const readonly = load_status !== "ready" || is_action_running; // 首次快照到达前，配置写入口与页面控件共用锁。
  const test_disabled =
    runtime_snapshot.global?.modelTest === true || is_testing || is_action_running;
  const auth_disabled = test_disabled || runtime_snapshot.owner !== null;

  /**
   * 提交模型字段修改并同步后端快照。
   * 只有本次回包仍是该模型最新写入时才返回 `true`，需要据此关闭编辑入口的调用者必须检查结果。
   */
  const update_model_patch = useCallback(
    async (model_id: string, patch: ModelPatch): Promise<boolean> => {
      if (model_id === "") {
        return false;
      }

      const previous_snapshot = snapshot_ref.current;
      const optimistic_snapshot = apply_model_patch(previous_snapshot, model_id, patch);
      patch_request_seed_ref.current += 1;
      const request_id = patch_request_seed_ref.current;
      latest_patch_request_id_by_model_ref.current[model_id] = request_id;

      set_snapshot(optimistic_snapshot);

      try {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/update", {
          model_id,
          patch,
        });
        const next_snapshot = payload.snapshot;
        if (latest_patch_request_id_by_model_ref.current[model_id] !== request_id) {
          return false;
        }
        set_snapshot(next_snapshot);
        return true;
      } catch (error) {
        if (latest_patch_request_id_by_model_ref.current[model_id] === request_id) {
          push_error_toast(t("app.feedback.save_failed"), error);
          void refresh_snapshot();
        }
        return false;
      }
    },
    [refresh_snapshot, t],
  );

  /** 新增指定分类的模型并回填列表快照。 */
  const request_add_model = useCallback(
    async (model_type: ModelType): Promise<void> => {
      if (readonly) {
        return;
      }

      set_is_action_running(true);

      try {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/add", {
          model_type,
        });
        set_snapshot(payload.snapshot);
      } catch (error) {
        push_error_toast(t("app.feedback.create_failed"), error);
      } finally {
        set_is_action_running(false);
      }
    },
    [readonly, t],
  );

  /** 服务端复制配置，成功后以完整快照展示目标分类中的副本。 */
  const request_copy_model = useCallback(
    async (model_id: string): Promise<void> => {
      if (readonly) return;
      set_is_action_running(true);
      try {
        const payload = await api_fetch<ModelCopyResponse>("/api/models/copy", {
          model_id,
        });
        const next_snapshot = payload.snapshot;
        const copied_model = find_model(next_snapshot, payload.copied_model_id)!;
        set_snapshot(next_snapshot);
        push_toast(
          "success",
          t("model_page.feedback.copy_success", {
            CATEGORY: t(MODEL_TYPE_TITLE_KEY[copied_model.type]),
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

  /** 自定义分组会自动补齐至少一项；已下架预设允许清空分组。 */
  const request_delete_model = useCallback(
    (model_id: string): void => {
      if (readonly) {
        return;
      }

      const model = find_model(snapshot_ref.current, model_id);
      if (model === null) {
        return;
      }

      const group_count = snapshot_ref.current.models.filter(
        (entry) => entry.type === model.type,
      ).length;
      if (model.type !== "PRESET" && group_count <= 1) {
        push_toast("warning", t("model_page.feedback.delete_last_one"));
      } else {
        set_confirm_state({
          kind: "delete",
          model_id,
        });
      }
    },
    [readonly, t],
  );

  /** 记录模型预设恢复目标供确认。 */
  const request_reset_model = useCallback(
    (model_id: string): void => {
      if (readonly) {
        return;
      }

      set_confirm_state({
        kind: "reset",
        model_id,
      });
    },
    [readonly],
  );

  /** 账户退出由页面持有确认状态，菜单关闭后确认框继续存在。 */
  const request_logout = useCallback((): void => {
    if (!auth_disabled) set_confirm_state({ kind: "logout", model_id: null });
  }, [auth_disabled]);

  /** 提交模型顺序并同步列表结果。 */
  const request_reorder_models = useCallback(
    async (model_type: ModelType, ordered_model_ids: string[]): Promise<void> => {
      if (readonly) {
        return;
      }

      const previous_snapshot = snapshot_ref.current;
      const optimistic_snapshot = reorder_snapshot_group(
        previous_snapshot,
        model_type,
        ordered_model_ids,
      );
      if (optimistic_snapshot === previous_snapshot) {
        return;
      }

      set_snapshot(optimistic_snapshot);
      set_is_action_running(true);

      try {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/reorder", {
          ordered_model_ids,
        });
        set_snapshot(payload.snapshot);
      } catch (error) {
        set_snapshot(previous_snapshot);
        push_error_toast(t("app.feedback.save_failed"), error);
      } finally {
        set_is_action_running(false);
      }
    },
    [readonly, t],
  );

  /** 执行连接测试并展示服务端测试结果。 */
  const request_test_model = useCallback(
    async (model_id: string): Promise<void> => {
      if (test_disabled) {
        return;
      }

      set_is_testing(true);

      try {
        const result = await api_fetch<ModelTestResponse>("/api/models/test", {
          model_id,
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
  function open_dialog(kind: Exclude<ModelDialogState["kind"], null>, model_id: string): void {
    set_dialog_state({
      kind,
      model_id,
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
          model_id: current_confirm_state.model_id,
        });
        set_snapshot(payload.snapshot);
        if (dialog_state.model_id === current_confirm_state.model_id) {
          set_dialog_state(close_dialog_state());
        }
      } else if (current_confirm_state.kind === "reset") {
        const payload = await api_fetch<ModelPageSnapshotResponse>("/api/models/reset-preset", {
          model_id: current_confirm_state.model_id,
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
  }, [auth_disabled, confirm_state, dialog_state.model_id, readonly, t]);

  /** 取消当前模型确认流程。 */
  function close_confirm(): void {
    set_confirm_state(close_confirm_state());
  }

  return {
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
