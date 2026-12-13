import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useRef, useState } from "react";

import { api_fetch, api_get } from "@frontend/app/desktop/desktop-api";
import { invalidate_model_selection } from "@frontend/features/model-selection/use-model-selection";
import {
  confirm_antigravity_risk,
  should_confirm_antigravity_risk,
} from "@frontend/features/model-selection/antigravity-risk";
import type { ChatGPTLogoutResponse } from "@shared/model-auth";
import { apply_model_auth_snapshot } from "@frontend/app/state/model-auth-store";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useModelCatalogRevision } from "@frontend/app/state/model-catalog-store";

import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import {
  blur_active_element,
  type ModelConfirmState,
  type ModelDialogState,
} from "@frontend/pages/model-page/types";
import {
  normalize_model_selection,
  type ModelProviderId,
  type ModelThinkingLevel,
  type ProviderCatalogEntry,
} from "@domain/model";
import { is_default_provider_api_url } from "@domain/model-endpoint";

import type {
  ConnectionTestResponse,
  ModelPageSnapshot,
  ModelPageSnapshotResponse,
  ModelProvidersResponse,
  ProviderModelPatch,
  ProviderPatch,
} from "@shared/model-page";
import type { ModelSelectionChange, ModelSelectionSnapshot } from "@shared/model-selection";

const EMPTY_SNAPSHOT: ModelPageSnapshot = {
  model_selection: normalize_model_selection({}),
  providers: [],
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

/** 重置模块级页面与目录缓存，供测试隔离用例状态。 */
export function reset_model_providers_cache_for_tests(): void {
  page_cache = undefined;
}

/** 按模型条目 ID 反查所属供应商标识与思考等级，避免重复展开供应商树。 */
function find_provider_model(
  snapshot: ModelPageSnapshot,
  entry_id: string | null,
): { provider_id: string; thinking_level: ModelThinkingLevel } | null {
  if (entry_id === null) return null;
  for (const provider of snapshot.providers) {
    const model = provider.models.find((item) => item.id === entry_id);
    if (model !== undefined) {
      return { provider_id: provider.id, thinking_level: model.thinking.level };
    }
  }
  return null;
}

/** 判断选模变更是否与当前快照的目标槽位和思考等级完全一致。 */
function is_same_model_selection(
  snapshot: ModelPageSnapshot,
  change: ModelSelectionChange,
  target_thinking_level?: ModelThinkingLevel,
): boolean {
  const level = "thinking_level" in change ? change.thinking_level : undefined;
  return (
    snapshot.model_selection[change.target] === change.entry_id &&
    (level === undefined || target_thinking_level === level)
  );
}

/** 管理模型页供应商、搜索配置、模块级缓存、弹窗与串行写队列。 */
export function useModelPageState() {
  const { t } = useI18n();
  const catalog_revision = useModelCatalogRevision();
  const catalog_instance = catalog_revision.split(":")[0] ?? ""; // 从 `instance:rev` 中拆出后端实例 ID

  const runtime_snapshot = useRuntimeSnapshot();
  const cached = page_cache?.instance === catalog_instance ? page_cache : undefined;
  const [snapshot, set_snapshot] = useState<ModelPageSnapshot>(cached?.snapshot ?? EMPTY_SNAPSHOT);
  const latest_snapshot = useRef(snapshot); // 写队列可在 React 重渲染前开始下一笔操作。

  /** 同步更新页面、写队列和当前后端实例的缓存。 */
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
  const load_request_ref = useRef(0); // 重试、保存和卸载都会使在途查询失效。
  const [is_action_running, set_is_action_running] = useState(false);
  const [is_testing, set_is_testing] = useState(false);
  const [dialog_state, set_dialog_state] = useState<ModelDialogState>(null);
  const [confirm_state, set_confirm_state] = useState<ModelConfirmState>(null);
  const action_running = useRef(false); // 在 React 渲染禁用状态前阻止重复操作。
  const testing = useRef(false); // 连通测试本地互斥锁，防止连点重复发起请求。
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

  /** 保存成功后废止旧查询，再通知已切回选模控件的页面补读。 */
  const apply_saved_snapshot = useCallback(
    (next: ModelPageSnapshot) => {
      ++load_request_ref.current;
      apply_snapshot(next);
      invalidate_model_selection();
    },
    [apply_snapshot],
  );

  /** 串行提交写命令、废止旧查询并应用后端返回的最新快照，返回写入前的旧快照供比较。 */
  const write_snapshot = useCallback(
    (path: string, body: Record<string, unknown>) => {
      return enqueue_write(async () => {
        const previous = latest_snapshot.current;
        const result = await api_fetch<ModelPageSnapshotResponse>(path, body);
        apply_saved_snapshot(result.snapshot);
        return previous;
      });
    },
    [apply_saved_snapshot, enqueue_write],
  );

  /** 先让聚焦输入失焦触发自动保存，再等待串行写队列清空，避免获取/测试读到旧凭据。 */
  const flush_pending_writes = useCallback(async (): Promise<void> => {
    blur_active_element();
    await writes.current;
  }, []);

  const [prev_catalog_revision, set_prev_catalog_revision] = useState(catalog_revision);
  if (catalog_revision !== prev_catalog_revision) {
    set_prev_catalog_revision(catalog_revision);
    if (load_status === "error") set_load_status("loading");
  }

  /** 按当前后端实例并行拉取页面快照与供应商目录并写回状态。 */
  const run_refresh = useCallback(
    async (token: number): Promise<void> => {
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
    },
    [apply_snapshot, catalog_instance, t],
  );

  /** 首刷失败进入恢复界面，已有快照刷新失败时保留快照。 */
  const refresh_snapshot = useCallback(async (): Promise<void> => {
    const token = ++load_request_ref.current;
    set_load_status((status) => (status === "ready" ? status : "loading"));
    await run_refresh(token);
  }, [run_refresh]);

  // 目录修订号变化时自动刷新页面快照，卸载时递增值使在途旧请求失效。
  useEffect(() => {
    const token = ++load_request_ref.current;
    void run_refresh(token);
    return () => {
      load_request_ref.current += 1;
    };
  }, [catalog_revision, run_refresh]);

  const active_dialog_search =
    dialog_state?.kind === "search_basic"
      ? snapshot.search_models.find((m) => m.id === dialog_state.config_id)
      : undefined; // 当前打开弹窗对应的搜索供应商快照
  const active_dialog_provider =
    dialog_state?.kind === "provider"
      ? (snapshot.providers.find((provider) => provider.id === dialog_state.provider_id) ?? null)
      : null; // 当前打开弹窗对应的 LLM 供应商快照

  const readonly = load_status !== "ready" || is_action_running; // 未就绪或独占操作期间禁止编辑
  const test_disabled =
    runtime_snapshot.global?.modelTest === true || is_testing || is_action_running; // 连通测试与独占动作互斥
  const auth_disabled = test_disabled || runtime_snapshot.owner !== null; // 有任意后端任务占锁时禁止登出

  /** 统一执行写命令并在失败时弹出对应错误提示。 */
  const commit_snapshot_write = useCallback(
    async (
      path: string,
      body: Record<string, unknown>,
      error_key: LocaleKey,
    ): Promise<ModelPageSnapshot | null> => {
      if (readonly || action_running.current) return null;
      try {
        return await write_snapshot(path, body);
      } catch (error) {
        push_error_toast(t(error_key), error);
        return null;
      }
    },
    [readonly, t, write_snapshot],
  );

  /** 独占动作包装：加锁期间置页面为只读，防止并发新增/复制/删除/登出。 */
  const run_exclusive_action = useCallback(
    async <T>(task: () => Promise<T>): Promise<T | undefined> => {
      if (readonly || action_running.current) return undefined;
      action_running.current = true;
      set_is_action_running(true);
      try {
        return await task();
      } finally {
        action_running.current = false;
        set_is_action_running(false);
      }
    },
    [readonly],
  );

  /** 统一执行 LLM 模型或搜索供应商连通测试，发起前先冲刷在途自动保存。 */
  const run_connection_test = useCallback(
    async (path: string, body: Record<string, unknown>): Promise<void> => {
      if (test_disabled || testing.current || action_running.current) return;
      testing.current = true;
      set_is_testing(true);
      try {
        await flush_pending_writes();
        const result = await api_fetch<ConnectionTestResponse>(path, body);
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
    [flush_pending_writes, t, test_disabled],
  );

  /** 更新供应商连接与名称；切换协议且旧 URL 非默认时提示用户核对地址。 */
  const update_provider_patch = useCallback(
    async (provider_id: string, patch: ProviderPatch): Promise<boolean> => {
      const previous = await commit_snapshot_write(
        "/api/models/providers/update",
        { provider_id, patch },
        "app.feedback.save_failed",
      );
      if (previous === null) return false;
      if (patch.protocol !== undefined && patch.api_url === undefined) {
        // 地址失焦保存可能先于协议切换排队，按切换前实际保存的配置判断。
        const old = previous.providers.find((provider) => provider.id === provider_id);
        if (old && old.protocol !== patch.protocol && old.auth === "key") {
          const rule = providers.find((item) => item.provider_id === old.provider);
          if (!is_default_provider_api_url(old.api_url, old.protocol, rule?.urls[old.protocol])) {
            push_toast("warning", t("model_page.feedback.protocol_changed_check_api_url"));
          }
        }
      }
      return true;
    },
    [commit_snapshot_write, providers, t],
  );

  /** 更新供应商下单个模型的参数。 */
  const update_provider_model_patch = useCallback(
    async (provider_id: string, id: string, patch: ProviderModelPatch): Promise<boolean> =>
      (await commit_snapshot_write(
        "/api/models/entries/update",
        { provider_id, id, patch },
        "app.feedback.save_failed",
      )) !== null,
    [commit_snapshot_write],
  );

  /** 向供应商批量追加 1..N 个模型。 */
  const request_add_provider_models = useCallback(
    async (provider_id: string, model_ids: readonly string[]): Promise<boolean> =>
      (await commit_snapshot_write(
        "/api/models/entries/add",
        { provider_id, model_ids: [...model_ids] },
        "app.feedback.create_failed",
      )) !== null,
    [commit_snapshot_write],
  );

  /** 删除供应商下的单条模型。 */
  const request_delete_provider_model = useCallback(
    async (provider_id: string, id: string): Promise<boolean> =>
      (await commit_snapshot_write(
        "/api/models/entries/delete",
        { provider_id, id },
        "app.feedback.delete_failed",
      )) !== null,
    [commit_snapshot_write],
  );

  /** 按拖拽后的顺序重排单个供应商旗下的模型。 */
  const request_reorder_provider_models = useCallback(
    async (provider_id: string, ordered_ids: string[]): Promise<void> => {
      await commit_snapshot_write(
        "/api/models/entries/reorder",
        { provider_id, ordered_ids },
        "app.feedback.save_failed",
      );
    },
    [commit_snapshot_write],
  );

  /** 更新搜索供应商的接口密钥。 */
  const update_search_key = useCallback(
    async (id: string, api_key: string): Promise<boolean> =>
      (await commit_snapshot_write(
        "/api/models/search/update",
        { id, patch: { api_key } },
        "app.feedback.save_failed",
      )) !== null,
    [commit_snapshot_write],
  );

  /** 按所选模板新增用户供应商，成功后关闭选择列表。 */
  const request_add_provider = useCallback(
    async (provider: ModelProviderId): Promise<boolean> => {
      const ok = await run_exclusive_action(async () => {
        try {
          await write_snapshot("/api/models/providers/add", { provider });
          return true;
        } catch (error) {
          push_error_toast(t("app.feedback.create_failed"), error);
          return false;
        }
      });
      return ok === true;
    },
    [run_exclusive_action, t, write_snapshot],
  );

  /** 深拷贝用户供应商及旗下模型，副本名称与位置由后端统一决定。 */
  const request_copy_provider = useCallback(
    async (provider_id: string): Promise<void> => {
      await run_exclusive_action(async () => {
        try {
          await write_snapshot("/api/models/providers/copy", { provider_id });
        } catch (error) {
          push_error_toast(t("app.feedback.copy_failed"), error);
        }
      });
    },
    [run_exclusive_action, t, write_snapshot],
  );

  /** 用户组至少保留一个供应商，其余可删除的供应商由用户确认。 */
  const request_delete_provider = useCallback(
    (provider_id: string): void => {
      if (readonly || action_running.current) return;
      const target = snapshot.providers.find((entry) => entry.id === provider_id);
      if (!target || target.group === "llm_preset") return;
      if (
        !snapshot.providers.some((entry) => entry.id !== provider_id && entry.group === "llm_user")
      ) {
        push_toast("warning", t("model_page.feedback.delete_last_provider"));
      } else {
        set_confirm_state({ kind: "delete", provider_id });
      }
    },
    [readonly, snapshot.providers, t],
  );

  /** 打开重置预设供应商的确认弹窗。 */
  const request_reset_provider = useCallback(
    (provider_id: string): void => {
      if (readonly || action_running.current) return;
      set_confirm_state({ kind: "reset", provider_id });
    },
    [readonly],
  );

  /** 打开重置搜索供应商密钥的确认弹窗。 */
  const request_reset_search = useCallback(
    (config_id: string): void => {
      if (readonly || action_running.current) return;
      set_confirm_state({ kind: "reset_search", config_id });
    },
    [readonly],
  );

  /** 账户退出由页面持有确认状态，菜单关闭后确认框继续存在。 */
  const request_logout = useCallback((): void => {
    if (!auth_disabled) set_confirm_state({ kind: "logout" });
  }, [auth_disabled]);

  /** 拖动预览由 `useReorder` 持有，保存成功后才替换页面快照。 */
  const request_reorder_providers = useCallback(
    async (ordered_ids: string[], kind: "llm" | "search" = "llm"): Promise<void> => {
      await commit_snapshot_write(
        kind === "search" ? "/api/models/search/reorder" : "/api/models/providers/reorder",
        kind === "search" ? { ordered_ids } : { ordered_provider_ids: ordered_ids },
        "app.feedback.save_failed",
      );
    },
    [commit_snapshot_write],
  );

  /** 与 AGENT 页及工作台共用同一用途写入接口，沿页面写队列串行落盘。 */
  const request_select_model_usage = useCallback(
    async (change: ModelSelectionChange): Promise<void> => {
      if (readonly || action_running.current) return;
      // 仅针对 LLM 用途槽：先在入队前拦截切入 Antigravity 的风险确认，避免等待确认阻塞写队列。
      if (change.target !== "agent_search") {
        const current = latest_snapshot.current;
        const next_entry = find_provider_model(current, change.entry_id);
        if (is_same_model_selection(current, change, next_entry?.thinking_level)) return;
        const current_entry = find_provider_model(current, current.model_selection[change.target]);
        if (
          should_confirm_antigravity_risk(current_entry?.provider_id, next_entry?.provider_id) &&
          !(await confirm_antigravity_risk())
        ) {
          return;
        }
        if (action_running.current) return; // 等待确认期间若有独占操作启动，放弃本次写入
      }
      try {
        await enqueue_write(async () => {
          const current = latest_snapshot.current;
          const next_entry =
            change.target === "agent_search" ? null : find_provider_model(current, change.entry_id);
          if (is_same_model_selection(current, change, next_entry?.thinking_level)) return;
          const result = await api_fetch<ModelSelectionSnapshot>("/api/models/select", change);
          // `/api/models/select` 返回窄快照，局部合入变更的用途选择与思考等级，避免整页重拉。
          const selected =
            change.target === "agent_search" || change.entry_id === null
              ? undefined
              : result.models.find((model) => model.id === change.entry_id);
          const latest = latest_snapshot.current;
          apply_saved_snapshot({
            ...latest,
            model_selection: result.model_selection,
            providers:
              selected === undefined
                ? latest.providers
                : latest.providers.map((provider) =>
                    provider.id !== selected.provider_id
                      ? provider
                      : {
                          ...provider,
                          models: provider.models.map((model) =>
                            model.id === selected.id
                              ? {
                                  ...model,
                                  thinking: { level: selected.thinking_level },
                                  available_thinking_levels: selected.available_thinking_levels,
                                }
                              : model,
                          ),
                        },
                  ),
          });
        });
      } catch (error) {
        push_error_toast(t("app.feedback.save_failed"), error);
      }
    },
    [apply_saved_snapshot, enqueue_write, readonly, t],
  );

  /** 执行单模型连通测试。 */
  const request_test_provider_model = useCallback(
    (provider_id: string, id: string): Promise<void> =>
      run_connection_test("/api/models/entries/test", { provider_id, id }),
    [run_connection_test],
  );

  /** 执行搜索供应商连通测试。 */
  const request_test_search = useCallback(
    (id: string): Promise<void> => run_connection_test("/api/models/search/test", { id }),
    [run_connection_test],
  );

  /** 打开指定供应商的设置弹窗。 */
  function open_provider_dialog(provider_id: string): void {
    set_dialog_state({ kind: "provider", provider_id });
  }

  /** 打开指定搜索供应商的密钥设置弹窗。 */
  function open_search_dialog(config_id: string): void {
    set_dialog_state({ kind: "search_basic", config_id });
  }

  /** 关闭当前打开的设置弹窗。 */
  function close_dialog(): void {
    set_dialog_state(null);
  }

  /** 页面确认后执行删除供应商、重置或账户退出，共用提交互斥与错误反馈。 */
  const confirm_dialog = useCallback(async (): Promise<void> => {
    const current_confirm_state = confirm_state;
    set_confirm_state(null);
    if (current_confirm_state === null) return;
    if (current_confirm_state.kind === "logout" && (auth_disabled || testing.current)) {
      return;
    }

    await run_exclusive_action(async () => {
      try {
        if (current_confirm_state.kind === "logout") {
          await writes.current;
          const payload = await api_fetch<ChatGPTLogoutResponse>("/api/models/auth/logout", {});
          apply_model_auth_snapshot(payload.snapshot);
          apply_saved_snapshot(payload.models);
        } else if (current_confirm_state.kind === "delete") {
          await write_snapshot("/api/models/providers/delete", {
            provider_id: current_confirm_state.provider_id,
          });
          set_dialog_state((current) =>
            current?.kind === "provider" &&
            current.provider_id === current_confirm_state.provider_id
              ? null
              : current,
          );
        } else if (current_confirm_state.kind === "reset_search") {
          await write_snapshot("/api/models/search/reset", { id: current_confirm_state.config_id });
        } else if (current_confirm_state.kind === "reset") {
          await write_snapshot("/api/models/providers/reset-preset", {
            provider_id: current_confirm_state.provider_id,
          });
        }
      } catch (error) {
        const error_key: LocaleKey =
          current_confirm_state.kind === "logout"
            ? "app.feedback.model_request_failed"
            : current_confirm_state.kind === "delete"
              ? "app.feedback.delete_failed"
              : "app.feedback.save_failed";
        push_error_toast(t(error_key), error);
      }
    });
  }, [apply_saved_snapshot, auth_disabled, confirm_state, run_exclusive_action, t, write_snapshot]);

  /** 关闭当前确认弹窗。 */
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
    confirm_state,
    active_dialog_provider,
    active_dialog_search,
    flush_pending_writes,
    update_search_key,
    request_add_provider,
    request_copy_provider,
    request_delete_provider,
    request_reset_provider,
    request_reset_search,
    request_logout,
    request_reorder_providers,
    request_select_model_usage,
    update_provider_patch,
    update_provider_model_patch,
    request_add_provider_models,
    request_delete_provider_model,
    request_reorder_provider_models,
    request_test_provider_model,
    request_test_search,
    open_provider_dialog,
    open_search_dialog,
    close_dialog,
    confirm_dialog,
    close_confirm,
  };
}
