import { DragDropProvider, type DragDropEventHandlers } from "@dnd-kit/react";
import { useAntigravityAuthSnapshot } from "@frontend/app/state/model-auth-store";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { FilterableOptionDialog } from "./dialogs/filterable-option-dialog";
import {
  type ProviderCatalogEntry,
  get_provider_display_name,
  get_model_access,
  type ModelProviderId,
  type ModelGroup,
  MODEL_GROUPS,
  DEFAULT_CUSTOM_PROVIDER_ID,
  MODEL_SELECTION_TARGETS,
  type ModelSelectionTarget,
} from "@domain/model";
import { useEffect, useEffectEvent, useMemo, useState, type JSX } from "react";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { Plus } from "lucide-react";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";

import { useI18n } from "@frontend/app/locale/locale-context";
import "@frontend/pages/model-page/model-page.css";
import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { ModelCategoryCard } from "@frontend/pages/model-page/components/model-category-card";
import { ModelItemChip } from "@frontend/pages/model-page/components/model-item-chip";
import { ModelItemMenu } from "@frontend/pages/model-page/components/model-item-menu";
import { ModelUsageSlots } from "@frontend/pages/model-page/components/model-usage-slots";
import { ModelAdvancedSettingsDialog } from "@frontend/pages/model-page/dialogs/model-advanced-settings-dialog";
import { ModelBasicSettingsDialog } from "@frontend/pages/model-page/dialogs/model-basic-settings-dialog";
import { useModelPageState } from "@frontend/pages/model-page/use-model-page-state";
import { AppButton } from "@frontend/widgets/app-button";
import { AppActionDialog, AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { SORTABLE_PROVIDER_OPTIONS } from "@frontend/widgets/interactions/sortable";
import { useReorder } from "@frontend/widgets/interactions/use-reorder";
import { useChatGPTLogin } from "./use-chatgpt-login";
import { ChatGPTLoginDialog } from "./dialogs/chatgpt-login-dialog";

type ModelDropData = { usage?: ModelSelectionTarget };

const ANTIGRAVITY_DOWNLOAD_URL = "https://antigravity.google/download";

/** 管理模型配置、排序与全应用模型用途；跨区拖拽与组内排序共用单一 DragDropProvider。 */
export function ModelPage(): JSX.Element {
  const { t } = useI18n();
  const open_link = useExternalLink();
  const chatgpt_login = useChatGPTLogin();

  const model_page_state = useModelPageState();
  const [antigravity_setup_open, set_antigravity_setup_open] = useState(false);
  const { providers, active_dialog_model: model, dialog_state, confirm_state } = model_page_state;
  const editing_antigravity = model !== null && get_model_access(model) === "antigravity";
  const acp = useAntigravityAuthSnapshot(antigravity_setup_open || editing_antigravity);
  const close_antigravity_settings = useEffectEvent(() => {
    if (editing_antigravity) model_page_state.close_dialog();
  });
  useEffect(() => {
    if (acp?.status === "disconnected") close_antigravity_settings();
    if (acp?.status === "connected") set_antigravity_setup_open(false);
  }, [acp?.status]);
  const providers_by_id = useMemo(
    () => new Map(providers.map((provider) => [provider.provider_id, provider])),
    [providers],
  );
  const find_provider = (id: string) =>
    providers_by_id.get(id) ?? providers_by_id.get(DEFAULT_CUSTOM_PROVIDER_ID);

  const models = model_page_state.snapshot.models;
  const { by_id, ids } = useMemo(() => {
    const ids: Record<ModelGroup, string[]> = { llm_preset: [], llm_user: [] };
    for (const model of models) ids[model.group].push(model.id);
    return { ids, by_id: new Map(models.map((model) => [model.id, model])) };
  }, [models]); // 拖拽预览只改变顺序，模型及其分组以同一份快照为准。
  const reorder_options = {
    disabled: model_page_state.readonly,
    on_reorder: model_page_state.request_reorder_models,
  };
  const llm_preset = useReorder({ ...reorder_options, ids: ids.llm_preset });
  const llm_user = useReorder({ ...reorder_options, ids: ids.llm_user });
  const reorder = { llm_preset, llm_user };
  const group_of = (id: unknown) => (typeof id === "string" ? by_id.get(id)?.group : undefined);
  const [outside_group, set_outside_group] = useState(false); // 离开来源组时显示已保存的顺序。

  const on_drag_start: DragDropEventHandlers<ModelDropData>["onDragStart"] = (event, manager) => {
    const group = group_of(event.operation.source?.id);
    if (group) reorder[group].events.onDragStart(event, manager);
  };

  const on_drag_over: DragDropEventHandlers<ModelDropData>["onDragOver"] = (event, manager) => {
    const group = group_of(event.operation.source?.id);
    const same_group = group !== undefined && group_of(event.operation.target?.id) === group;
    set_outside_group(!same_group);
    if (same_group) reorder[group].events.onDragOver(event, manager);
  };

  // 只有同组落点可以提交预览；落入用途槽时，同一次松手只写用途。
  const on_drag_end: DragDropEventHandlers<ModelDropData>["onDragEnd"] = (event, manager) => {
    set_outside_group(false);
    const id = event.operation.source?.id;
    if (typeof id !== "string") return;
    const group = by_id.get(id)?.group;
    if (!group) return;
    const target = event.operation.target;
    reorder[group].events.onDragEnd(
      group_of(target?.id) === group ? event : { ...event, canceled: true },
      manager,
    );
    if (!event.canceled && target?.data.usage)
      void model_page_state.request_select_model_usage({ target: target.data.usage, model_id: id });
  };
  const displayed_models = (group: ModelGroup) =>
    (outside_group ? ids[group] : reorder[group].ordered_ids).map((id) => by_id.get(id)!);
  const drag_disabled = model_page_state.readonly || llm_preset.pending || llm_user.pending;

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
        description={confirm_state ? t(`model_page.confirm.${confirm_state.kind}.description`) : ""}
        onConfirm={model_page_state.confirm_dialog}
        onClose={model_page_state.close_confirm}
        confirmDisabled={confirm_state?.kind === "logout" && model_page_state.auth_disabled}
      />

      {model && dialog_state?.kind === "basic" && (
        <ModelBasicSettingsDialog
          key={model.id}
          provider={find_provider(model.provider)}
          test_disabled={model_page_state.test_disabled}
          model={model}
          readonly={model_page_state.readonly}
          onPatch={(patch) => model_page_state.update_model_patch(model.id, patch)}
          onRequestTestModel={() => model_page_state.request_test_model(model.id)}
          onClose={model_page_state.close_dialog}
        />
      )}

      {model && dialog_state?.kind === "advanced" && (
        <ModelAdvancedSettingsDialog
          key={model.id}
          model={model}
          readonly={model_page_state.readonly}
          onPatch={(patch) => model_page_state.update_model_patch(model.id, patch)}
          onAgentLimitsAdjusted={() => {
            push_toast("warning", t("model_page.feedback.agent_limits_adjusted"));
          }}
          onClose={model_page_state.close_dialog}
        />
      )}

      <DragDropProvider<ModelDropData>
        {...SORTABLE_PROVIDER_OPTIONS}
        onDragStart={on_drag_start}
        onDragOver={on_drag_over}
        onDragEnd={on_drag_end}
      >
        <ModelUsageSlots
          models={model_page_state.snapshot.models}
          providers={providers}
          selection={model_page_state.snapshot.model_selection}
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
              add_action={
                group === "llm_user" ? (
                  <AddModelButton
                    group={group}
                    providers={model_page_state.providers}
                    disabled={model_page_state.readonly}
                    onAdd={model_page_state.request_add_model}
                  />
                ) : null
              }
            >
              {displayed_models(group).map((entry, index) => (
                <ModelItemChip
                  key={entry.id}
                  icon={find_provider(entry.provider)?.icon ?? null}
                  model={entry}
                  index={index}
                  drag_disabled={drag_disabled}
                  usages={MODEL_SELECTION_TARGETS.filter(
                    (usage) => model_page_state.snapshot.model_selection[usage] === entry.id,
                  )}
                  menu={
                    <ModelItemMenu
                      model={entry}
                      readonly={model_page_state.readonly}
                      auth_disabled={model_page_state.auth_disabled || chatgpt_login.busy}
                      on_configure={() => set_antigravity_setup_open(true)}
                      on_login={() => {
                        void chatgpt_login.start();
                      }}
                      on_open_settings={(kind) => model_page_state.open_dialog(kind, entry.id)}
                      on_copy={() => {
                        void model_page_state.request_copy_model(entry.id);
                      }}
                      on_reset={() => model_page_state.request_reset_model(entry.id)}
                      on_logout={model_page_state.request_logout}
                      on_delete={() => model_page_state.request_delete_model(entry.id)}
                    />
                  }
                />
              ))}
            </ModelCategoryCard>
          ))}
        </section>
      </DragDropProvider>
      {model_page_state.load_status === "error" && <AppContentState status="error" />}
    </div>
  );
}

/** 用户选定供应商并保存成功后关闭选择列表，失败时保留重试入口。 */
function AddModelButton(props: {
  group: ModelGroup;
  providers: readonly ProviderCatalogEntry[];
  disabled: boolean;
  onAdd: (provider: ModelProviderId) => Promise<boolean>;
}) {
  const { t, locale } = useI18n();
  const [open, set_open] = useState(false);
  const options = useMemo(
    () =>
      props.providers
        .filter((provider) => provider.group === props.group)
        .map((provider) => ({
          id: provider.provider_id,
          label: get_provider_display_name(provider, locale),
          icon: <ModelProviderIcon icon={provider.icon} />,
        })),
    [props.providers, props.group, locale],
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
