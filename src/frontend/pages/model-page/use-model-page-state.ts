import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useRef, useState } from "react";

import { api_fetch, api_get } from "@frontend/app/desktop/desktop-api";
import type { ChatGPTLogoutResponse } from "@shared/model-auth";
import { apply_model_auth_snapshot } from "@frontend/app/state/model-auth-store";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useModelCatalogRevision } from "@frontend/app/state/model-catalog-store";

import { useI18n } from "@frontend/app/locale/locale-context";
import type { ModelConfirmState, ModelDialogState } from "@frontend/pages/model-page/types";
import {
  get_model_access,
  normalize_model_selection,
  type ProviderCatalogEntry,
  type ModelProviderId,
} from "@domain/model";
import { is_default_provider_api_url } from "@domain/model-endpoint";

import type {
  ModelProvidersResponse,
  ModelPageSnapshot,
  ModelPageSnapshotResponse,
  ModelPatch,
  ConnectionTestResponse,
} from "@shared/model-page";
import type { ModelSelectionChange, ModelSelectionSnapshot } from "@shared/model-selection";

const EMPTY_SNAPSHOT: ModelPageSnapshot = {
  model_selection: normalize_model_selection({}),
  models: [],
  search_models: [],
};

// 目录和页面快照共用后端实例边界，换实例时整槽替换。
let page_cache:
  | {
      instance: string;
      providers_request: Promise<ModelProvidersResponse>;
      snapshot?: ModelPageSnapshot;
      providers?: readonly ProviderCatalogEntry[];
    }
  | undefined;

export function reset_model_providers_cache_for_tests(): void {
  page_cache = undefined;
}

/** 模型页只展示后端快照，页面拥有弹窗与提交状态。 */
export function useModelPageState() {
  const { t } = useI18n();
  const catalog_revision = useModelCatalogRevision();
  const catalog_instance = catalog_revision.split(":")[0] ?? "";

  const runtime_snapshot = useRuntimeSnapshot();
  const cached = page_cache?.instance === catalog_instance ? page_cache : undefined;
  const [snapshot, set_snapshot] = useState<ModelPageSnapshot>(cached?.snapshot ?? EMPTY_SNAPSHOT);
  const latest_snapshot = useRef(snapshot); // 写队列可在 React 重渲染前开始下一笔操作。
  const apply_snapshot = useCallback(
    (next: ModelPageSnapshot) => {
      if (page_cache?.instance === catalog_instance) page_cache.snapshot = next;
      latest_snapshot.current = next;
      set_snapshot(next);
    },
    [catalog_instance],
  );
  const [load_status, set_load_status] = useState<"loading" | "ready" | "error">(
    cached?.snapshot ? "ready" : "loading",
  );
  const [providers, set_providers] = useState<readonly ProviderCatalogEntry[]>(
    cached?.providers ?? [],
  );
  const load_request_ref = useRef(0); // 重试与卸载使旧查询失效。
  const [is_action_running, set_is_action_running] = useState(false);
  const [is_testing, set_is_testing] = useState(false);
  const [dialog_state, set_dialog_state] = useState<ModelDialogState>(null);
  const [confirm_state, set_confirm_state] = useState<ModelConfirmState>(null);
  const action_running = useRef(false); // 在 React 渲染禁用状态前阻止重复操作。
  const testing = useRef(false);
  const writes = useRef(Promise.resolve()); // 全页写命令按用户操作顺序发送。
  /** 失败由各写入口反馈，下一笔操作仍按用户提交顺序执行。 */
  const enqueue_write = useCallback(<T>(write: () => Promise<T>) => {
    const request = writes.current.then(write);
    writes.current = request.then(
      () => {},
      () => {},
    );
    return request;
  }, []);
  const write_snapshot = useCallback(
    (path: string, body: Record<string, unknown>) => {
      return enqueue_write(async () => {
        const previous = latest_snapshot.current;
        const result = await api_fetch<ModelPageSnapshotResponse>(path, body);
        ++load_request_ref.current; // 此前发起的查询可能看不到本次写入。
        apply_snapshot(result.snapshot);
        return previous;
      });
    },
    [apply_snapshot, enqueue_write],
  );

  /** 首刷失败进入恢复界面，已有模型刷新失败时保留快照。 */
  const refresh_snapshot = useCallback(async (): Promise<void> => {
    const token = ++load_request_ref.current;
    set_load_status((status) => (status === "ready" ? status : "loading"));
    try {
      if (page_cache?.instance !== catalog_instance) {
        const providers_request = api_get<ModelProvidersResponse>("/api/models/providers").catch(
          (error) => {
            if (page_cache?.providers_request === providers_request) page_cache = undefined;
            throw error;
          },
        );
        page_cache = { instance: catalog_instance, providers_request };
      }
      const cache = page_cache;
      const [payload, catalog] = await Promise.all([
        api_fetch<ModelPageSnapshotResponse>("/api/models/snapshot", {}),
        cache.providers_request,
      ]);
      if (token !== load_request_ref.current) return;
      cache.providers = catalog.providers;
      set_providers(catalog.providers);
      apply_snapshot(payload.snapshot);
      set_load_status("ready");
    } catch (error) {
      if (token !== load_request_ref.current) return;
      push_error_toast(t("app.feedback.refresh_failed"), error);
      set_load_status((status) => (status === "ready" ? status : "error"));
    }
  }, [apply_snapshot, catalog_instance, t]);

  useEffect(() => {
    void refresh_snapshot();
    return () => {
      load_request_ref.current += 1;
    };
  }, [refresh_snapshot, catalog_revision]);

  const active_dialog_search =
    dialog_state?.kind === "search_basic"
      ? snapshot.search_models.find((m) => m.id === dialog_state.config_id)
      : undefined;
  const active_dialog_model =
    dialog_state?.kind === "search_basic"
      ? null
      : (snapshot.models.find((model) => model.id === dialog_state?.config_id) ?? null);

  const readonly = load_status !== "ready" || is_action_running; // 首次快照到达前，配置写入口与页面控件共用锁。
  const test_disabled =
    runtime_snapshot.global?.modelTest === true || is_testing || is_action_running;
  const auth_disabled = test_disabled || runtime_snapshot.owner !== null;

  const update_model_patch = useCallback(
    async (config_id: string, patch: ModelPatch): Promise<boolean> => {
      if (readonly || action_running.current) return false;
      try {
        const previous = await write_snapshot("/api/models/update", {
          model_id: config_id,
          patch,
        });
        if (patch.protocol !== undefined && patch.api_url === undefined) {
          // 地址失焦保存可能先于协议切换排队，按切换前实际保存的配置判断。
          const old = previous.models.find((model) => model.id === config_id);
          if (old && old.protocol !== patch.protocol && get_model_access(old) === "api_key") {
            const provider = providers.find((rule) => rule.provider_id === old.provider);
            if (
              !is_default_provider_api_url(old.api_url, old.protocol, provider?.urls[old.protocol])
            )
              push_toast("warning", t("model_page.feedback.protocol_changed_check_api_url"));
          }
        }
        return true;
      } catch (error) {
        push_error_toast(t("app.feedback.save_failed"), error);
        return false;
      }
    },
    [providers, readonly, t, write_snapshot],
  );

  async function update_search_key(id: string, api_key: string) {
    if (readonly || action_running.current) return false;
    try {
      await write_snapshot("/api/models/search/update", { id, patch: { api_key } });
      return true;
    } catch (error) {
      push_error_toast(t("app.feedback.save_failed"), error);
      return false;
    }
  }

  /** 按所选供应商创建模型配置，成功后关闭选择入口。 */
  const request_add_model = useCallback(
    async (provider: ModelProviderId): Promise<boolean> => {
      if (readonly || action_running.current) {
        return false;
      }

      action_running.current = true;
      set_is_action_running(true);

      try {
        await write_snapshot("/api/models/add", {
          provider,
        });
        return true;
      } catch (error) {
        push_error_toast(t("app.feedback.create_failed"), error);
        return false;
      } finally {
        action_running.current = false;
        set_is_action_running(false);
      }
    },
    [readonly, t, write_snapshot],
  );

  /** 副本名称与位置由后端快照统一决定。 */
  const request_copy_model = useCallback(
    async (config_id: string): Promise<void> => {
      if (readonly || action_running.current) return;
      action_running.current = true;
      set_is_action_running(true);
      try {
        await write_snapshot("/api/models/copy", {
          model_id: config_id,
        });
      } catch (error) {
        push_error_toast(t("app.feedback.copy_failed"), error);
      } finally {
        action_running.current = false;
        set_is_action_running(false);
      }
    },
    [readonly, t, write_snapshot],
  );

  /** 用户组至少保留一个模型，其余可删除的模型由用户确认。 */
  const request_delete_model = useCallback(
    (config_id: string): void => {
      if (readonly || action_running.current) {
        return;
      }

      const model = snapshot.models.find((entry) => entry.id === config_id);
      if (!model || model.group === "llm_preset") return;
      if (
        model.group === "llm_user" &&
        !snapshot.models.some((entry) => entry.id !== config_id && entry.group === "llm_user")
      ) {
        push_toast("warning", t("model_page.feedback.delete_last_one"));
      } else {
        set_confirm_state({
          kind: "delete",
          config_id,
        });
      }
    },
    [readonly, snapshot, t],
  );

  const request_reset_model = useCallback(
    (config_id: string, kind: "llm" | "search" = "llm"): void => {
      if (readonly || action_running.current) {
        return;
      }

      set_confirm_state({
        kind: kind === "search" ? "reset_search" : "reset",
        config_id,
      });
    },
    [readonly],
  );

  /** 账户退出由页面持有确认状态，菜单关闭后确认框继续存在。 */
  const request_logout = useCallback((): void => {
    if (!auth_disabled) set_confirm_state({ kind: "logout" });
  }, [auth_disabled]);

  /** 拖动预览由 `useReorder` 持有，保存成功后才替换页面快照。 */
  const request_reorder_models = useCallback(
    async (ordered_model_ids: string[], kind: "llm" | "search" = "llm"): Promise<void> => {
      if (readonly || action_running.current) {
        return;
      }

      try {
        await write_snapshot(
          kind === "search" ? "/api/models/search/reorder" : "/api/models/reorder",
          kind === "search" ? { ordered_ids: ordered_model_ids } : { ordered_model_ids },
        );
      } catch (error) {
        push_error_toast(t("app.feedback.save_failed"), error);
      }
    },
    [readonly, t, write_snapshot],
  );

  /** 与 AGENT 页及工作台共用同一用途写入接口，沿页面写队列串行落盘。 */
  const request_select_model_usage = useCallback(
    async (change: ModelSelectionChange): Promise<void> => {
      if (readonly || action_running.current) return;
      try {
        await enqueue_write(async () => {
          // 前一笔选择可能仍在保存，只能在轮到本次写入时判断是否重复。
          const current = latest_snapshot.current;
          const level = "thinking_level" in change ? change.thinking_level : undefined;

          if (
            current.model_selection[change.target] === change.model_id &&
            (level === undefined ||
              current.models.find((model) => model.id === change.model_id)?.thinking.level ===
                level)
          )
            return;
          const result = await api_fetch<ModelSelectionSnapshot>("/api/models/select", change);
          ++load_request_ref.current;
          const selected =
            change.target === "agent_search"
              ? undefined
              : result.models.find((model) => model.id === change.model_id);
          const latest = latest_snapshot.current; // 保存期间的目录刷新可能已更新其他模型。
          apply_snapshot({
            ...latest,
            model_selection: result.model_selection,
            models:
              selected === undefined
                ? latest.models
                : latest.models.map((model) =>
                    model.id === selected.id
                      ? {
                          ...model,
                          thinking: { level: selected.thinking_level },
                          available_thinking_levels: selected.available_thinking_levels,
                        }
                      : model,
                  ),
          });
        });
      } catch (error) {
        push_error_toast(t("app.feedback.save_failed"), error);
      }
    },
    [apply_snapshot, enqueue_write, readonly, t],
  );

  /** 执行连接测试并展示服务端测试结果。 */
  const request_test_model = useCallback(
    async (config_id: string, kind: "llm" | "search" = "llm"): Promise<void> => {
      if (test_disabled || testing.current || action_running.current) {
        return;
      }

      testing.current = true;
      set_is_testing(true);

      try {
        await writes.current; // 点击测试触发输入框失焦时，先用刚保存的配置。
        const result = await api_fetch<ConnectionTestResponse>(
          kind === "search" ? "/api/models/search/test" : "/api/models/test",
          kind === "search" ? { id: config_id } : { model_id: config_id },
        );
        if (result.success) {
          push_toast("success", result.result_msg);
        } else {
          push_error_toast(t("model_page.feedback.test_failed"), result.result_msg);
        }
      } catch (error) {
        push_error_toast(t("model_page.feedback.test_failed"), error);
      } finally {
        testing.current = false;
        set_is_testing(false);
      }
    },
    [test_disabled, t],
  );

  function open_dialog(kind: NonNullable<ModelDialogState>["kind"], config_id: string): void {
    set_dialog_state({
      kind,
      config_id,
    });
  }

  function close_dialog(): void {
    set_dialog_state(null);
  }

  /** 页面确认后执行删除、重置或账户退出，共用提交互斥与错误反馈。 */
  const confirm_dialog = useCallback(async (): Promise<void> => {
    const current_confirm_state = confirm_state;
    set_confirm_state(null);

    if (current_confirm_state === null) {
      return;
    }
    if (
      readonly ||
      action_running.current ||
      (current_confirm_state.kind === "logout" && (auth_disabled || testing.current))
    ) {
      return;
    }

    action_running.current = true;
    set_is_action_running(true);

    try {
      if (current_confirm_state.kind === "logout") {
        await writes.current;
        const payload = await api_fetch<ChatGPTLogoutResponse>("/api/models/auth/logout", {});
        apply_model_auth_snapshot(payload.snapshot);
        ++load_request_ref.current;
        apply_snapshot(payload.models);
        set_dialog_state((current) => {
          if (current?.kind === "search_basic") return current;
          const model = payload.models.models.find((entry) => entry.id === current?.config_id);
          return model && get_model_access(model) === "chatgpt" ? null : current;
        });
      } else if (current_confirm_state.kind === "delete") {
        await write_snapshot("/api/models/delete", {
          model_id: current_confirm_state.config_id,
        });
        set_dialog_state((current) =>
          current?.kind !== "search_basic" && current?.config_id === current_confirm_state.config_id
            ? null
            : current,
        );
      } else if (current_confirm_state.kind === "reset_search") {
        await write_snapshot("/api/models/search/reset", { id: current_confirm_state.config_id });
      } else if (current_confirm_state.kind === "reset") {
        await write_snapshot("/api/models/reset-preset", {
          model_id: current_confirm_state.config_id,
        });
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
      action_running.current = false;
      set_is_action_running(false);
    }
  }, [apply_snapshot, auth_disabled, confirm_state, readonly, t, write_snapshot]);

  function close_confirm(): void {
    set_confirm_state(null);
  }

  return {
    providers,
    load_status,
    refresh_snapshot,
    snapshot,
    readonly,
    test_disabled,
    auth_disabled,
    dialog_state,
    confirm_state,
    active_dialog_model,
    active_dialog_search,
    update_search_key,
    request_add_model,
    request_copy_model,
    request_delete_model,
    request_reset_model,
    request_logout,
    request_reorder_models,
    request_select_model_usage,
    update_model_patch,
    request_test_model,
    open_dialog,
    close_dialog,
    confirm_dialog,
    close_confirm,
  };
}
