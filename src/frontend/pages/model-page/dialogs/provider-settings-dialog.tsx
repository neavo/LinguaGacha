import { type JSX, useState } from "react";

import {
  MODEL_PROTOCOLS,
  supports_provider_protocol,
  type ModelSelection,
  type ProviderRule,
} from "@domain/model";
import { build_model_request_url } from "@domain/model-endpoint";
import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@frontend/shadcn/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import type {
  ProviderEntrySnapshot,
  ProviderModelEntrySnapshot,
  ProviderModelPatch,
  ProviderPatch,
} from "@shared/model-page";
import { blur_active_element } from "../types";
import { ModelEditDialog } from "./model-edit-dialog";
import { ModelFieldInput } from "./model-field-input";
import { ModelSelectorDialog } from "./model-selector-dialog";
import { ProviderModelsSection, type ProviderModelEditSection } from "./provider-models-section";

type ProviderSettingsDialogProps = {
  rule?: ProviderRule | undefined;
  provider: ProviderEntrySnapshot;
  model_selection: ModelSelection;
  readonly: boolean;
  test_disabled: boolean;
  onPatchProvider: (patch: ProviderPatch) => Promise<boolean>;
  onAddModels: (model_ids: readonly string[]) => Promise<boolean>;
  onPatchModel: (id: string, patch: ProviderModelPatch) => Promise<boolean>;
  onDeleteModel: (id: string) => Promise<boolean>;
  onReorderModels: (ordered_ids: string[]) => Promise<void>;
  onTestModel: (id: string) => void;
  onBeforeFetch: () => Promise<void>;
  onAgentLimitsAdjusted: () => void;
  onClose: () => void;
};

/** 供应商设置弹窗内互斥展开的子弹窗状态机。 */
type ProviderSubDialog =
  | null
  | { kind: "add_selector" }
  | { kind: "add_manual" }
  | { kind: "edit_model_id"; entry_id: string }
  | { kind: "edit_concurrency"; entry_id: string }
  | { kind: "edit_advanced"; entry_id: string };

/** 手动新增或改名模型标识的独立条件挂载小弹窗，避免主弹窗维护常驻输入草稿。 */
function ModelIdInputDialog(props: {
  initial_value: string;
  editing_entry_id?: string | undefined;
  models: readonly ProviderModelEntrySnapshot[];
  readonly: boolean;
  submitting: boolean;
  onSubmit: (model_id: string) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const [value, set_value] = useState(props.initial_value);
  // 校验非空且同供应商内不重名（改名时排除自身条目 UUID）。
  const validation = useFieldValidation(() => {
    const trimmed = value.trim();
    if (!trimmed) return t("model_page.feedback.model_id_required");
    const duplicated = props.models.some(
      (item) => item.model_id === trimmed && item.id !== props.editing_entry_id,
    );
    return duplicated ? t("model_page.feedback.model_id_duplicated") : null;
  });

  return (
    <AppPageDialog
      open
      initialFocus={validation.input.ref}
      size="sm"
      submitting={props.submitting}
      onClose={props.onClose}
      primaryAction={{
        label: t("app.action.confirm"),
        shortcut: "submit",
        disabled: props.readonly,
        onSelect: () => {
          if (!validation.accept()) return;
          return props.onSubmit(value.trim());
        },
      }}
    >
      <ValidatedInput
        {...validation.input}
        className="model-page__field model-page__field--full"
        value={value}
        readOnly={props.readonly || props.submitting}
        placeholder={t("model_page.fields.model_id.placeholder")}
        onChange={(event) => set_value(event.target.value)}
      />
    </AppPageDialog>
  );
}

/**
 * 供应商设置弹窗：
 * 1. 上半区：显示名称、接口协议、接口地址(+实时预览)、接口密钥；
 * 2. 底部：模型列表（拖拽排序 + 新增下拉 + 条目摘要与槽位着色标注 + 编辑菜单）。
 */
export function ProviderSettingsDialog(props: ProviderSettingsDialogProps): JSX.Element {
  const { t } = useI18n();
  const { provider } = props;

  const [sub_dialog, set_sub_dialog] = useState<ProviderSubDialog>(null); // 当前打开的子弹窗
  const [submitting_model_id, set_submitting_model_id] = useState(false); // 防止新增或改名重复提交
  const [confirm_delete_entry_id, set_confirm_delete_entry_id] = useState<string | null>(null); // 待确认删除的模型 UUID

  const editing_model_entry =
    sub_dialog !== null && "entry_id" in sub_dialog
      ? (provider.models.find((entry) => entry.id === sub_dialog.entry_id) ?? null)
      : null;

  const name_readonly = props.readonly || provider.group === "llm_preset"; // 预设供应商名称跟随语言只读
  // 未知模板无目录规则时，仅保留当前协议以避免无效切换。
  const protocols = MODEL_PROTOCOLS.filter((protocol) =>
    props.rule ? supports_provider_protocol(props.rule, protocol) : protocol === provider.protocol,
  );
  const preview_model_id = provider.models[0]?.model_id ?? "{model}"; // 预览 URL 借用首个模型标识
  const request_url = build_model_request_url(
    provider.api_url,
    provider.protocol,
    preview_model_id,
    provider.auth,
  );

  /** 统一串行化新增与改名提交，成功后关闭子弹窗。 */
  async function run_model_submit(task: () => Promise<boolean>): Promise<void> {
    if (props.readonly || submitting_model_id) return;
    set_submitting_model_id(true);
    try {
      if (await task()) {
        set_sub_dialog(null);
      }
    } finally {
      set_submitting_model_id(false);
    }
  }

  /** 提交手动输入或远端多选追加的模型列表。 */
  async function commit_add_models(model_ids: readonly string[]): Promise<void> {
    if (model_ids.length === 0) return;
    await run_model_submit(() => props.onAddModels(model_ids));
  }

  /** 提交模型标识改名，无变化直接关闭。 */
  async function commit_edit_model_id(model_id: string): Promise<void> {
    if (editing_model_entry === null) return;
    if (model_id === editing_model_entry.model_id) {
      set_sub_dialog(null);
      return;
    }
    await run_model_submit(() => props.onPatchModel(editing_model_entry.id, { model_id }));
  }

  /** 拉取远端列表前先冲刷在途自动保存，确保使用刚修改的 URL/Key。 */
  async function handle_open_fetch(): Promise<void> {
    if (props.readonly) return;
    await props.onBeforeFetch();
    set_sub_dialog({ kind: "add_selector" });
  }

  /** 打开指定模型的标识、并发限制或高级设置子弹窗。 */
  function handle_edit_model(section: ProviderModelEditSection, entry_id: string): void {
    const kind =
      section === "model_id"
        ? "edit_model_id"
        : section === "concurrency"
          ? "edit_concurrency"
          : "edit_advanced";
    set_sub_dialog({ kind, entry_id });
  }

  /** 关闭前先让聚焦中的输入失焦，避免按 Esc 直接卸载时丢失未提交的合法改动。 */
  function handle_close(): void {
    blur_active_element();
    props.onClose();
  }

  /** 仅剩最后一个模型时拦截并提示，否则弹出倒计时确认框。 */
  function handle_delete_model_click(entry_id: string): void {
    if (props.readonly) return;
    if (provider.models.length <= 1) {
      push_toast("warning", t("model_page.feedback.delete_last_model"));
      return;
    }
    set_confirm_delete_entry_id(entry_id);
  }

  /** 确认删除后向串行写队列提交删除请求。 */
  function handle_confirm_delete_model(): void {
    const target_id = confirm_delete_entry_id;
    set_confirm_delete_entry_id(null);
    if (target_id === null || props.readonly) return;
    void props.onDeleteModel(target_id);
  }

  return (
    <>
      <AppPageDialog
        open
        initialFocus="popup"
        size="viewport"
        onClose={handle_close}
        bodyClassName="overflow-hidden p-0"
      >
        <SettingsList>
          <SettingCardRow
            variant="group"
            action_width="content"
            title={t("model_page.fields.name.title")}
            description={t("model_page.fields.name.description")}
            action={
              <ModelFieldInput
                className="model-page__field model-page__field--md"
                value={provider.name}
                validate={(text) => (text.trim() ? null : t("app.feedback.name_required"))}
                readOnly={name_readonly}
                placeholder={t("model_page.fields.name.placeholder")}
                normalize={(text) => text.trim()}
                onCommit={(name) => props.onPatchProvider({ name })}
              />
            }
          />

          <SettingCardRow
            variant="group"
            action_width="content"
            title={t("model_page.fields.protocol.title")}
            description={t("model_page.fields.protocol.description")}
            action={
              <Select
                value={provider.protocol}
                disabled={props.readonly}
                onValueChange={(value) => {
                  const protocol = protocols.find((option) => option === value);
                  if (protocol && protocol !== provider.protocol) {
                    void props.onPatchProvider({ protocol });
                  }
                }}
              >
                <SelectTrigger className="model-page__field model-page__field--md">
                  <SelectValue>{provider.protocol}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {protocols.map((protocol) => (
                      <SelectItem key={protocol} value={protocol}>
                        {protocol}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            }
          />

          {/* 仅 `key` 认证供应商允许编辑接口地址与单行接口密钥 */}
          {provider.auth === "key" ? (
            <>
              <SettingCardRow
                variant="group"
                action_width="content"
                title={t("model_page.fields.api_url.title")}
                description={
                  <Tooltip>
                    <TooltipTrigger
                      render={<span tabIndex={0} className="model-page__request-url" />}
                    >
                      {t("model_page.fields.api_url.description", { URL: request_url })}
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="break-all">
                      {request_url}
                    </TooltipContent>
                  </Tooltip>
                }
                action={
                  <ModelFieldInput
                    preview
                    className="model-page__field model-page__field--lg"
                    value={provider.api_url}
                    readOnly={props.readonly}
                    placeholder={t("model_page.fields.api_url.placeholder")}
                    validate={(text) =>
                      text.trim() ? null : t("model_page.feedback.api_url_required")
                    }
                    normalize={(text) => text.trim()}
                    onCommit={(api_url) => props.onPatchProvider({ api_url })}
                  />
                }
              />

              <SettingCardRow
                variant="group"
                action_width="content"
                title={t("model_page.fields.api_key.title")}
                description={t("model_page.fields.api_key.description")}
                action={
                  <ModelFieldInput
                    preview
                    className="model-page__field model-page__field--lg"
                    value={provider.api_key}
                    readOnly={props.readonly}
                    placeholder={t("model_page.fields.api_key.placeholder")}
                    validate={(text) =>
                      // 接口密钥必须非空且为单行，禁止粘贴多行轮询密钥。
                      text.trim() && !/[\r\n]/u.test(text)
                        ? null
                        : t("model_page.feedback.api_key_invalid")
                    }
                    normalize={(text) => text.trim()}
                    onCommit={(api_key) => props.onPatchProvider({ api_key })}
                  />
                }
              />
            </>
          ) : null}

          <ProviderModelsSection
            protocol={provider.protocol}
            models={provider.models}
            model_selection={props.model_selection}
            readonly={props.readonly}
            test_disabled={props.test_disabled}
            onOpenInput={() => set_sub_dialog({ kind: "add_manual" })}
            onOpenFetch={() => void handle_open_fetch()}
            onReorderModels={props.onReorderModels}
            onPatchModel={props.onPatchModel}
            onTestModel={props.onTestModel}
            onEditModel={handle_edit_model}
            onDeleteModel={handle_delete_model_click}
          />
        </SettingsList>
      </AppPageDialog>

      {sub_dialog?.kind === "add_selector" ? (
        <ModelSelectorDialog
          provider_id={provider.id}
          existing_model_ids={new Set(provider.models.map((item) => item.model_id))}
          readonly={props.readonly}
          submitting={submitting_model_id}
          onConfirm={(model_ids) => commit_add_models(model_ids)}
          onClose={() => set_sub_dialog(null)}
        />
      ) : null}

      {sub_dialog?.kind === "add_manual" ? (
        <ModelIdInputDialog
          key="add_manual"
          initial_value=""
          models={provider.models}
          readonly={props.readonly}
          submitting={submitting_model_id}
          onSubmit={(model_id) => commit_add_models([model_id])}
          onClose={() => set_sub_dialog(null)}
        />
      ) : null}

      {sub_dialog?.kind === "edit_model_id" && editing_model_entry !== null ? (
        <ModelIdInputDialog
          key={`edit_model_id:${editing_model_entry.id}`}
          initial_value={editing_model_entry.model_id}
          editing_entry_id={editing_model_entry.id}
          models={provider.models}
          readonly={props.readonly}
          submitting={submitting_model_id}
          onSubmit={commit_edit_model_id}
          onClose={() => set_sub_dialog(null)}
        />
      ) : null}

      {(sub_dialog?.kind === "edit_concurrency" || sub_dialog?.kind === "edit_advanced") &&
      editing_model_entry !== null ? (
        <ModelEditDialog
          key={`${sub_dialog.kind}:${editing_model_entry.id}`}
          section={sub_dialog.kind === "edit_concurrency" ? "concurrency" : "advanced"}
          auth={provider.auth}
          model={editing_model_entry}
          readonly={props.readonly}
          onPatch={(patch) => props.onPatchModel(editing_model_entry.id, patch)}
          onAgentLimitsAdjusted={props.onAgentLimitsAdjusted}
          onClose={() => set_sub_dialog(null)}
        />
      ) : null}

      <AppConfirmDialog
        open={confirm_delete_entry_id !== null}
        description={t("model_page.confirm.delete_model.description")}
        confirmDelay
        onConfirm={handle_confirm_delete_model}
        onClose={() => set_confirm_delete_entry_id(null)}
      />
    </>
  );
}
