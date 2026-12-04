import { type JSX, useMemo, useState } from "react";
import { PencilLine, RefreshCw, Send, SlidersHorizontal, Trash2 } from "lucide-react";

import {
  MODEL_PROTOCOLS,
  supports_model_speed_level,
  supports_provider_protocol,
  type ProviderRule,
} from "@domain/model";
import { build_model_request_url } from "@domain/model-endpoint";
import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { MODEL_THINKING_LEVEL_LABEL_KEY } from "@frontend/features/model-selection/model-selection-meta";
import { Card, CardContent, CardTitle } from "@frontend/shadcn/card";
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
import { AppButton } from "@frontend/widgets/app-button";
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
import { MODEL_SPEED_LEVEL_LABEL_KEY, blur_active_element } from "../types";
import { ModelEditDialog } from "./model-edit-dialog";
import { ModelFieldInput } from "./model-field-input";
import { ModelSelectorDialog } from "./model-selector-dialog";
import { CollapsibleRequestJsonCard } from "./request-json-editor";

type ProviderSettingsDialogProps = {
  rule?: ProviderRule | undefined;
  provider: ProviderEntrySnapshot;
  readonly: boolean;
  test_disabled: boolean;
  onPatchProvider: (patch: ProviderPatch) => Promise<boolean>;
  onAddModels: (model_ids: readonly string[]) => Promise<boolean>;
  onPatchModel: (id: string, patch: ProviderModelPatch) => Promise<boolean>;
  onDeleteModel: (id: string) => Promise<boolean>;
  onTestModel: (id: string) => void;
  onBeforeFetch: () => Promise<void>;
  onAgentLimitsAdjusted: () => void;
  onClose: () => void;
};

/**
 * 供应商设置弹窗：
 * 1. 上半区：显示名称、接口协议、接口地址(+实时预览)、接口密钥、默认折叠的自定义请求头（extra_headers）；
 * 2. 底部：模型列表（输入/获取多选追加 + 条目纯值摘要与双列 Tooltip + 测试/编辑/删除）。
 */
export function ProviderSettingsDialog(props: ProviderSettingsDialogProps): JSX.Element {
  const { t } = useI18n();
  const { provider } = props;

  const [add_mode, set_add_mode] = useState<null | "input" | "selector">(null);
  const [model_id_input, set_model_id_input] = useState("");
  const [adding_models, set_adding_models] = useState(false);
  const [editing_model_id, set_editing_model_id] = useState<string | null>(null);
  const [confirm_delete_model_id, set_confirm_delete_model_id] = useState<string | null>(null);

  const can_delete_model = provider.models.length > 1; // 每个供应商至少保留 1 个模型

  const existing_model_ids = useMemo(
    () => new Set(provider.models.map((item) => item.model_id)),
    [provider.models],
  );
  const input_validation = useFieldValidation(() => {
    if (add_mode !== "input") return null;
    const trimmed = model_id_input.trim();
    if (!trimmed) return t("model_page.feedback.model_id_required");
    if (existing_model_ids.has(trimmed)) return t("model_page.feedback.model_id_duplicated");
    return null;
  });

  const name_readonly = props.readonly || provider.group === "llm_preset"; // 预设供应商名称跟随语言只读
  const protocols = MODEL_PROTOCOLS.filter((protocol) =>
    props.rule ? supports_provider_protocol(props.rule, protocol) : protocol === provider.protocol,
  );
  const preview_model_id = provider.models[0]?.model_id ?? "{model}"; // 预览 URL 借用首个模型标识
  const request_url = build_model_request_url(
    provider.api_url,
    provider.protocol,
    preview_model_id,
    props.rule?.urls[provider.protocol],
    provider.auth,
  );
  const editing_model =
    editing_model_id === null
      ? null
      : (provider.models.find((entry) => entry.id === editing_model_id) ?? null);

  /** 提交手动输入或远端多选追加的模型列表，成功后关闭子弹窗。 */
  async function commit_add_models(model_ids: readonly string[]): Promise<void> {
    if (props.readonly || adding_models || model_ids.length === 0) return;
    set_adding_models(true);
    try {
      if (await props.onAddModels(model_ids)) {
        set_add_mode(null);
      }
    } finally {
      set_adding_models(false);
    }
  }

  /** 拉取远端列表前先冲刷在途自动保存，确保使用刚修改的 URL/Key/请求头。 */
  async function handle_open_fetch(): Promise<void> {
    if (props.readonly) return;
    await props.onBeforeFetch();
    set_add_mode("selector");
  }

  /** 关闭前先让聚焦中的输入失焦，避免按 Esc 直接卸载时丢失未提交的合法改动。 */
  function handle_close(): void {
    blur_active_element();
    props.onClose();
  }

  /** 仅剩最后一个模型时拦截并提示，否则弹出倒计时确认框。 */
  function handle_delete_model_click(model_id: string): void {
    if (props.readonly) return;
    if (!can_delete_model) {
      push_toast("warning", t("model_page.feedback.delete_last_model"));
      return;
    }
    set_confirm_delete_model_id(model_id);
  }

  /** 确认删除后向串行写队列提交删除请求。 */
  function handle_confirm_delete_model(): void {
    const target_id = confirm_delete_model_id;
    set_confirm_delete_model_id(null);
    if (target_id === null || props.readonly) return;
    void props.onDeleteModel(target_id);
  }

  /** 限流阈值 0 展示为「自动」，其余展示原数值。 */
  function format_limit_value(value: number): string {
    return value === 0 ? t("model_page.fields.models.auto") : String(value);
  }

  /** 渲染单条模型摘要行与双列悬浮明细；不支持速度等级的协议回退默认展示。 */
  function render_model_row(entry: ProviderModelEntrySnapshot): JSX.Element {
    const thinking_text = t(MODEL_THINKING_LEVEL_LABEL_KEY[entry.thinking.level]);
    const effective_speed = supports_model_speed_level(provider.protocol)
      ? entry.request.speed_level
      : "DEFAULT";
    const speed_text = t(MODEL_SPEED_LEVEL_LABEL_KEY[effective_speed]);
    const concurrency_text = format_limit_value(entry.threshold.concurrency_limit);
    const rpm_text = format_limit_value(entry.threshold.rpm_limit);
    const summary_text = `${thinking_text} · ${speed_text} · ${concurrency_text} · ${rpm_text}`;

    return (
      <div key={entry.id} className="model-page__provider-model-row">
        <div className="model-page__provider-model-copy">
          <span className="model-page__provider-model-id">{entry.model_id}</span>
          <Tooltip>
            <TooltipTrigger
              render={
                <span tabIndex={0} className="model-page__provider-model-summary">
                  {summary_text}
                </span>
              }
            />
            <TooltipContent side="bottom">
              <div className="grid grid-cols-[auto_auto] gap-x-8 gap-y-0.5 tabular-nums">
                <span>{t("model_page.fields.thinking.title")}</span>
                <span className="text-right">{thinking_text}</span>
                <span>{t("model_page.fields.speed.title")}</span>
                <span className="text-right">{speed_text}</span>
                <span>{t("model_page.fields.concurrency_limit.title")}</span>
                <span className="text-right">{concurrency_text}</span>
                <span>{t("model_page.fields.rpm_limit.title")}</span>
                <span className="text-right">{rpm_text}</span>
              </div>
            </TooltipContent>
          </Tooltip>
        </div>

        <div className="model-page__inline-button-group">
          <AppButton
            type="button"
            variant="outline"
            size="sm"
            disabled={props.test_disabled}
            onClick={() => props.onTestModel(entry.id)}
          >
            <Send data-icon="inline-start" />
            {t("model_page.action.test")}
          </AppButton>
          <AppButton
            type="button"
            variant="outline"
            size="sm"
            onClick={() => set_editing_model_id(entry.id)}
          >
            <SlidersHorizontal data-icon="inline-start" />
            {t("model_page.action.edit")}
          </AppButton>
          <AppButton
            type="button"
            variant="destructive"
            size="sm"
            disabled={props.readonly}
            onClick={() => handle_delete_model_click(entry.id)}
          >
            <Trash2 data-icon="inline-start" />
            {t("model_page.action.delete")}
          </AppButton>
        </div>
      </div>
    );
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

          {provider.auth === "api_key" ? (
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

          {provider.auth !== "antigravity_acp" ? (
            <CollapsibleRequestJsonCard
              title={t("model_page.fields.extra_headers.title")}
              description={t("model_page.fields.extra_headers.description")}
              placeholder={t("model_page.fields.extra_headers.placeholder")}
              invalid_message={t("model_page.feedback.json_format_error")}
              enabled={provider.extra_headers_custom_enable}
              value={provider.extra_headers}
              readonly={props.readonly}
              onToggle={(next_value) => {
                void props.onPatchProvider({ extra_headers_custom_enable: next_value });
              }}
              onCommit={(value) => props.onPatchProvider({ extra_headers: value })}
            />
          ) : null}

          <Card variant="group">
            <CardContent className="model-page__provider-models-card">
              <div className="model-page__provider-models-head">
                <CardTitle>{t("model_page.fields.models.title")}</CardTitle>
                <div className="model-page__inline-button-group">
                  <AppButton
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={props.readonly}
                    onClick={() => {
                      set_model_id_input("");
                      set_add_mode("input");
                    }}
                  >
                    <PencilLine data-icon="inline-start" />
                    {t("model_page.action.input")}
                  </AppButton>
                  <AppButton
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={props.readonly}
                    onClick={() => {
                      void handle_open_fetch();
                    }}
                  >
                    <RefreshCw data-icon="inline-start" />
                    {t("model_page.action.fetch")}
                  </AppButton>
                </div>
              </div>

              <div className="model-page__provider-models-list">
                {provider.models.map(render_model_row)}
              </div>
            </CardContent>
          </Card>
        </SettingsList>
      </AppPageDialog>

      {add_mode === "selector" ? (
        <ModelSelectorDialog
          provider_id={provider.id}
          existing_model_ids={existing_model_ids}
          readonly={props.readonly}
          submitting={adding_models}
          onConfirm={(model_ids) => commit_add_models(model_ids)}
          onClose={() => set_add_mode(null)}
        />
      ) : null}

      <AppPageDialog
        open={add_mode === "input"}
        initialFocus={input_validation.input.ref}
        size="sm"
        submitting={adding_models}
        onClose={() => set_add_mode(null)}
        primaryAction={{
          label: t("app.action.confirm"),
          shortcut: "submit",
          disabled: props.readonly,
          onSelect: () => {
            if (input_validation.accept()) return commit_add_models([model_id_input.trim()]);
          },
        }}
      >
        <ValidatedInput
          {...input_validation.input}
          className="model-page__field model-page__field--full"
          value={model_id_input}
          readOnly={props.readonly || adding_models}
          placeholder={t("model_page.fields.model_id.placeholder")}
          onChange={(event) => set_model_id_input(event.target.value)}
        />
      </AppPageDialog>

      {editing_model !== null ? (
        <ModelEditDialog
          key={editing_model.id}
          provider={provider}
          model={editing_model}
          readonly={props.readonly}
          onPatch={(patch) => props.onPatchModel(editing_model.id, patch)}
          onAgentLimitsAdjusted={props.onAgentLimitsAdjusted}
          onClose={() => set_editing_model_id(null)}
        />
      ) : null}

      <AppConfirmDialog
        open={confirm_delete_model_id !== null}
        description={t("model_page.confirm.delete_model.description")}
        confirmDelay
        onConfirm={handle_confirm_delete_model}
        onClose={() => set_confirm_delete_model_id(null)}
      />
    </>
  );
}
