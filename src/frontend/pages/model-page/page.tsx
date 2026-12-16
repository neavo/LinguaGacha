import type { SearchModelEntrySnapshot } from "@shared/model-page";
import { DragDropProvider, type DragDropEventHandlers } from "@dnd-kit/react";
import { useCallback, useEffect, useEffectEvent, useMemo, useState, type JSX } from "react";
import { Plus } from "lucide-react";

import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  LLM_SELECTION_TARGETS,
  MODEL_GROUPS,
  get_provider_display_name,
  type ModelGroup,
  type ModelProviderId,
  type ModelSelectionTarget,
  type ProviderCatalogEntry,
} from "@domain/model";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useAntigravityAuthSnapshot } from "@frontend/app/state/model-auth-store";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import { ModelCategoryCard } from "@frontend/pages/model-page/components/model-category-card";
import {
  LlmProviderChip,
  ProviderItemChip,
} from "@frontend/pages/model-page/components/model-item-chip";
import {
  ProviderItemMenu,
  SearchItemMenu,
} from "@frontend/pages/model-page/components/model-item-menu";
import {
  ModelUsageSlots,
  type PendingSlotMenu,
} from "@frontend/pages/model-page/components/model-usage-slots";
import { ChatGPTLoginDialog } from "@frontend/pages/model-page/dialogs/chatgpt-login-dialog";
import { FilterableOptionDialog } from "@frontend/pages/model-page/dialogs/filterable-option-dialog";
import { ProviderSettingsDialog } from "@frontend/pages/model-page/dialogs/provider-settings-dialog";
import { SearchBasicSettingsDialog } from "@frontend/pages/model-page/dialogs/search-basic-settings-dialog";
import "@frontend/pages/model-page/model-page.css";
import { useChatGPTLogin } from "@frontend/pages/model-page/use-chatgpt-login";
import { useModelPageState } from "@frontend/pages/model-page/use-model-page-state";
import { AppActionDialog, AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { AppButton } from "@frontend/widgets/app-button";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { SORTABLE_PROVIDER_OPTIONS } from "@frontend/widgets/interactions/sortable";
import { useReorder } from "@frontend/widgets/interactions/use-reorder";

/** 拖拽目标承载的用途槽或卡片分组元信息。 */
type ModelDropData = { usage?: ModelSelectionTarget; group?: ModelGroup | "search" };

const ANTIGRAVITY_DOWNLOAD_URL = "https://antigravity.google/download"; // Antigravity 客户端官方下载页

/** 管理供应商、旗下模型与全应用模型用途；跨区拖拽与组内排序共用单一 DragDropProvider。 */
export function ModelPage(): JSX.Element {
  const { t } = useI18n();
  const open_link = useExternalLink();
  const chatgpt_login = useChatGPTLogin();

  const model_page_state = useModelPageState();
  const [antigravity_setup_open, set_antigravity_setup_open] = useState(false); // Antigravity 安装引导弹窗开关
  const [pending_slot_menu, set_pending_slot_menu] = useState<PendingSlotMenu | null>(null); // 多模型供应商拖入用途槽后的待展开菜单
  const {
    providers: catalog_providers,
    active_dialog_provider: active_provider,
    confirm_state,
  } = model_page_state;

  const editing_antigravity = active_provider !== null && active_provider.auth === "agyacp";
  const acp = useAntigravityAuthSnapshot(antigravity_setup_open || editing_antigravity);
  if (antigravity_setup_open && acp?.status === "connected") set_antigravity_setup_open(false);
  const close_antigravity_settings = useEffectEvent(() => {
    if (editing_antigravity) model_page_state.close_dialog();
  });
  // ACP 断连时关闭已打开的设置弹窗。
  useEffect(() => {
    if (acp?.status === "disconnected") close_antigravity_settings();
  }, [acp?.status]);

  const catalog_by_id = useMemo(
    () => new Map(catalog_providers.map((provider) => [provider.provider_id, provider])),
    [catalog_providers],
  );
  /** 查找内置供应商模板，已移除或未知模板回退到自定义模板。 */
  const find_rule = useCallback(
    (id: string) => catalog_by_id.get(id) ?? catalog_by_id.get(DEFAULT_CUSTOM_PROVIDER_ID),
    [catalog_by_id],
  );
  /** 统一按模板 ID 解析供应商图标，供用途槽与芯片共用。 */
  const resolve_provider_icon = useCallback(
    (id: string) => find_rule(id)?.icon ?? null,
    [find_rule],
  );

  const configured_providers = model_page_state.snapshot.providers;
  const { by_id, ids } = useMemo(() => {
    const ids: Record<ModelGroup, string[]> = { llm_preset: [], llm_user: [] };
    for (const provider of configured_providers) ids[provider.group].push(provider.id);
    return {
      ids,
      by_id: new Map(configured_providers.map((provider) => [provider.id, provider])),
    };
  }, [configured_providers]);

  const reorder_options = {
    disabled: model_page_state.readonly,
    on_reorder: model_page_state.request_reorder_providers,
  };
  const llm_preset = useReorder({ ...reorder_options, ids: ids.llm_preset });
  const llm_user = useReorder({ ...reorder_options, ids: ids.llm_user });

  // 拖拽 ID 带分组前缀，同名 LLM 与搜索供应商可同时出现在页面。
  const { search_entries, search_ids } = useMemo(() => {
    const entries = new Map<string, SearchModelEntrySnapshot>(
      model_page_state.snapshot.search_models.map((entry) => [`search:${entry.id}`, entry]),
    );
    return { search_entries: entries, search_ids: [...entries.keys()] };
  }, [model_page_state.snapshot.search_models]);
  const search = useReorder({
    disabled: model_page_state.readonly,
    ids: search_ids,
    on_reorder: (ordered) =>
      model_page_state.request_reorder_providers(
        ordered.map((id) => search_entries.get(id)!.id),
        "search",
      ),
  });
  const reorder = { llm_preset, llm_user, search };

  /** 根据拖拽条目 ID 解析其所属卡片分组。 */
  function group_of(id: unknown) {
    if (typeof id !== "string") return undefined;
    return search_entries.has(id) ? "search" : by_id.get(id)?.group;
  }

  /** 解析拖拽落点归属的分组：既包含同组芯片，也包含卡片容器自身。 */
  function target_group(target: { id: unknown; data?: ModelDropData } | null | undefined) {
    return target?.data?.group ?? group_of(target?.id);
  }

  /** 拖拽开始时交由来源分组的排序器记录基线。 */
  const on_drag_start: DragDropEventHandlers<ModelDropData>["onDragStart"] = (event, manager) => {
    const group = group_of(event.operation.source?.id);
    if (group) reorder[group].events.onDragStart(event, manager);
  };

  /** 拖拽悬停时同组芯片预览重排，卡片内间隙保留预览，移出来源卡片时真正恢复起始顺序。 */
  const on_drag_over: DragDropEventHandlers<ModelDropData>["onDragOver"] = (event, manager) => {
    const group = group_of(event.operation.source?.id);
    if (!group) return;
    const target = event.operation.target;
    if (target_group(target) !== group) {
      reorder[group].reset();
      return;
    }
    if (target?.data?.group === undefined) {
      reorder[group].events.onDragOver(event, manager);
    }
  };

  /** 同组落点（含卡片内间隙与留白）提交排序；拖入用途槽时单模型直绑，多模型直出该供应商模型菜单。 */
  const on_drag_end: DragDropEventHandlers<ModelDropData>["onDragEnd"] = (event, manager) => {
    const id = event.operation.source?.id;
    if (typeof id !== "string") return;
    const group = group_of(id);
    if (!group) return;
    const target = event.operation.target;
    reorder[group].events.onDragEnd(
      target_group(target) === group ? event : { ...event, canceled: true },
      manager,
    );
    const usage = target?.data.usage;
    if (!usage || event.canceled) return;
    if (group === "search") {
      const entry = search_entries.get(id);
      if (usage === "agent_search" && entry?.configured) {
        void model_page_state.request_select_model_usage({ target: usage, entry_id: entry.id });
      }
      return;
    }
    if (usage === "agent_search") return;
    const provider = by_id.get(id);
    if (!provider) return;
    if (provider.models.length === 1) {
      const only_model = provider.models[0];
      if (only_model) {
        void model_page_state.request_select_model_usage({
          target: usage,
          entry_id: only_model.id,
        });
      }
    } else if (provider.models.length > 1) {
      // 延后到拖拽 pointerup 事件结束后再打开下拉菜单，避免松手事件冒泡触发菜单立即关闭。
      queueMicrotask(() => {
        set_pending_slot_menu({ usage, provider_id: provider.id });
      });
    }
  };

  /** 按当前拖拽预览或已保存顺序取出指定分组的供应商列表。 */
  const displayed_providers = (group: ModelGroup) =>
    reorder[group].ordered_ids.map((id) => by_id.get(id)!);
  const drag_disabled =
    model_page_state.readonly || llm_preset.pending || llm_user.pending || search.pending; // 任一分组保存中或只读时暂停拖拽
  const has_content =
    model_page_state.load_status === "ready" ||
    configured_providers.length > 0 ||
    model_page_state.snapshot.search_models.length > 0; // 已有缓存数据时在刷新或失败期间保持页面挂载
  const active_search = model_page_state.active_dialog_search;

  return (
    <div
      className="model-page page-shell page-shell--full"
      aria-busy={model_page_state.load_status === "loading"}
    >
      <AppActionDialog
        open={antigravity_setup_open}
        onClose={() => set_antigravity_setup_open(false)}
        description={t("model_page.antigravity.setup_instruction")}
        primaryAction={{
          label: t("model_page.action.open_download_page"),
          onSelect: () => open_link(ANTIGRAVITY_DOWNLOAD_URL),
        }}
      />
      <ChatGPTLoginDialog login={chatgpt_login} />
      <AppConfirmDialog
        open={confirm_state !== null}
        description={
          confirm_state
            ? t(
                `model_page.confirm.${confirm_state.kind === "reset_search" ? "reset" : confirm_state.kind}.description`,
              )
            : ""
        }
        confirmDelay={confirm_state?.kind === "delete"}
        onConfirm={model_page_state.confirm_dialog}
        onClose={model_page_state.close_confirm}
        confirmDisabled={confirm_state?.kind === "logout" && model_page_state.auth_disabled}
      />

      {active_search && (
        <SearchBasicSettingsDialog
          key={active_search.id}
          model={active_search}
          readonly={model_page_state.readonly}
          test_disabled={model_page_state.test_disabled}
          on_save={(key) => model_page_state.update_search_key(active_search.id, key)}
          on_test={() => void model_page_state.request_test_search(active_search.id)}
          on_close={model_page_state.close_dialog}
        />
      )}

      {active_provider && (
        <ProviderSettingsDialog
          key={active_provider.id}
          rule={find_rule(active_provider.provider)}
          provider={active_provider}
          model_selection={model_page_state.snapshot.model_selection}
          readonly={model_page_state.readonly}
          test_disabled={model_page_state.test_disabled}
          onPatchProvider={(patch) =>
            model_page_state.update_provider_patch(active_provider.id, patch)
          }
          onAddModels={(model_ids) =>
            model_page_state.request_add_provider_models(active_provider.id, model_ids)
          }
          onPatchModel={(id, patch) =>
            model_page_state.update_provider_model_patch(active_provider.id, id, patch)
          }
          onDeleteModel={(id) =>
            model_page_state.request_delete_provider_model(active_provider.id, id)
          }
          onReorderModels={(ordered_ids) =>
            model_page_state.request_reorder_provider_models(active_provider.id, ordered_ids)
          }
          onTestModel={(id) =>
            void model_page_state.request_test_provider_model(active_provider.id, id)
          }
          onBeforeFetch={model_page_state.flush_pending_writes}
          onAgentLimitsAdjusted={() => {
            push_toast("warning", t("model_page.feedback.agent_limits_adjusted"));
          }}
          onClose={model_page_state.close_dialog}
        />
      )}

      {has_content && (
        <DragDropProvider<ModelDropData>
          {...SORTABLE_PROVIDER_OPTIONS}
          onDragStart={on_drag_start}
          onDragOver={on_drag_over}
          onDragEnd={on_drag_end}
        >
          <ModelUsageSlots
            search_models={model_page_state.snapshot.search_models}
            providers={configured_providers}
            resolve_icon={resolve_provider_icon}
            selection={model_page_state.snapshot.model_selection}
            pending_slot_menu={pending_slot_menu}
            on_clear_pending_slot_menu={() => set_pending_slot_menu(null)}
            disabled={model_page_state.readonly}
            on_select={(change) => {
              void model_page_state.request_select_model_usage(change);
            }}
          />

          <section className="model-page__list" aria-label={t("model_page.title")}>
            {MODEL_GROUPS.map((group) => (
              <ModelCategoryCard
                key={group}
                group={group}
                drag_disabled={drag_disabled}
                add_action={
                  group === "llm_user" ? (
                    <AddProviderButton
                      providers={catalog_providers}
                      disabled={model_page_state.readonly}
                      onAdd={model_page_state.request_add_provider}
                    />
                  ) : null
                }
              >
                {displayed_providers(group).map((provider, index) => {
                  // 聚合该供应商旗下所有模型被显式绑定的用途槽并集，用于底部用途色条。
                  const provider_model_ids = new Set(provider.models.map((item) => item.id));
                  const usages = LLM_SELECTION_TARGETS.filter((usage) => {
                    const selected = model_page_state.snapshot.model_selection[usage];
                    return selected !== null && provider_model_ids.has(selected);
                  });
                  return (
                    <LlmProviderChip
                      key={provider.id}
                      icon={resolve_provider_icon(provider.provider)}
                      provider={provider}
                      index={index}
                      drag_disabled={drag_disabled}
                      usages={usages}
                      menu={
                        <ProviderItemMenu
                          provider={provider}
                          readonly={model_page_state.readonly}
                          auth_disabled={model_page_state.auth_disabled || chatgpt_login.busy}
                          on_configure={() => set_antigravity_setup_open(true)}
                          on_login={() => {
                            void chatgpt_login.start();
                          }}
                          on_open_settings={() =>
                            model_page_state.open_provider_dialog(provider.id)
                          }
                          on_open_docs={open_link}
                          on_copy={() => {
                            void model_page_state.request_copy_provider(provider.id);
                          }}
                          on_reset={() => model_page_state.request_reset_provider(provider.id)}
                          on_logout={model_page_state.request_logout}
                          on_delete={() => model_page_state.request_delete_provider(provider.id)}
                        />
                      }
                    />
                  );
                })}
              </ModelCategoryCard>
            ))}

            <ModelCategoryCard group="search" drag_disabled={drag_disabled}>
              {search.ordered_ids.map((id, index) => {
                const entry = search_entries.get(id)!;
                return (
                  <ProviderItemChip
                    key={id}
                    item={{ id, name: entry.name, group: "search" }}
                    disconnected={!entry.configured}
                    icon={entry.icon}
                    index={index}
                    drag_disabled={drag_disabled}
                    usages={
                      model_page_state.snapshot.model_selection.agent_search === entry.id
                        ? ["agent_search"]
                        : []
                    }
                    menu={
                      <SearchItemMenu
                        readonly={model_page_state.readonly}
                        on_open_settings={() => model_page_state.open_search_dialog(entry.id)}
                        docs_url={entry.docs_url}
                        on_open_docs={open_link}
                        on_reset={() => model_page_state.request_reset_search(entry.id)}
                      />
                    }
                  />
                );
              })}
            </ModelCategoryCard>
          </section>
        </DragDropProvider>
      )}

      {(model_page_state.load_status === "error" ||
        (!has_content && model_page_state.load_status === "loading")) && (
        <AppContentState
          status={model_page_state.load_status}
          on_retry={() => void model_page_state.refresh_snapshot()}
        />
      )}
    </div>
  );
}

/** 用户选定 llm_user 供应商模板并创建成功后关闭选择列表，失败时保留重试入口。 */
function AddProviderButton(props: {
  providers: readonly ProviderCatalogEntry[];
  disabled: boolean;
  onAdd: (provider: ModelProviderId) => Promise<boolean>;
}) {
  const { t, locale } = useI18n();
  const [open, set_open] = useState(false);
  const options = useMemo(
    () =>
      props.providers
        .filter((provider) => provider.group === "llm_user")
        .map((provider) => ({
          id: provider.provider_id,
          label: get_provider_display_name(provider, locale),
          icon: <ModelProviderIcon icon={provider.icon} />,
        })),
    [props.providers, locale],
  );
  return (
    <>
      <AppButton
        className="model-page__add-button"
        disabled={props.disabled}
        type="button"
        variant="outline"
        size="sm"
        onClick={() => set_open(true)}
      >
        <Plus data-icon="inline-start" />
        {t("app.action.add")}
      </AppButton>
      {open && (
        <FilterableOptionDialog
          options={options}
          submitting={props.disabled}
          onClose={() => set_open(false)}
          onConfirm={async (provider) => {
            if (await props.onAdd(provider)) set_open(false);
          }}
        />
      )}
    </>
  );
}
