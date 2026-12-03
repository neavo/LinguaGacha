import { ModelThresholdRow } from "./model-threshold-row";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { useModelAuthSnapshot } from "@frontend/app/state/model-auth-store";
import { ModelFieldInput } from "./model-field-input";
import { LevelOptions } from "@frontend/features/model-selection/level-options";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { ExternalLink, PencilLine, RefreshCw, Send } from "lucide-react";
import { type JSX, useRef, useState } from "react";

import {
  get_model_access,
  supports_provider_protocol,
  type ProviderRule,
  MODEL_PROTOCOLS,
  supports_model_speed_level,
  MODEL_SPEED_LEVELS,
  type ModelSpeedLevel,
  is_model_speed_level,
  is_model_thinking_level,
} from "@domain/model";
import { build_model_request_url } from "@domain/model-endpoint";
import { useI18n } from "@frontend/app/locale/locale-context";
import { MODEL_THINKING_LEVEL_LABEL_KEY } from "@frontend/features/model-selection/model-selection-meta";
import { ModelSelectorDialog } from "@frontend/pages/model-page/dialogs/model-selector-dialog";
import type { ModelEntrySnapshot, ModelPatch } from "@shared/model-page";
import { AppButton } from "@frontend/widgets/app-button";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@frontend/shadcn/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";

const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

type ModelBasicSettingsDialogProps = {
  provider?: ProviderRule | undefined;
  model: ModelEntrySnapshot;
  readonly: boolean;
  test_disabled: boolean;
  onPatch: (patch: ModelPatch) => Promise<boolean>;
  onRequestTestModel: () => void;
  onClose: () => void;
};

/** 显示文案与协议参数分别由界面和请求层拥有。 */
const SPEED_LABEL_KEYS = {
  STANDARD: "model_page.fields.speed.standard",
  FAST: "model_page.fields.speed.fast",
  ULTRAFAST: "model_page.fields.speed.ultrafast",
  DEFAULT: "model_page.fields.speed.default",
} as const;

/** 编辑显示名称、连接信息、思考与速度等级。 */
export function ModelBasicSettingsDialog(props: ModelBasicSettingsDialogProps): JSX.Element {
  const { t } = useI18n();
  const access = get_model_access(props.model);
  const email = useModelAuthSnapshot(access === "chatgpt")?.email;
  const open_link = useExternalLink();
  // 手动输入与目录选择共用一个编辑入口，一次只打开一个。
  const [model_id_editor, set_model_id_editor] = useState<null | "input" | "selector">(null);
  const [model_id_input_value, set_model_id_input_value] = useState("");
  const id_validation = useFieldValidation(() =>
    model_id_editor === "input" && !model_id_input_value.trim()
      ? t("model_page.feedback.model_id_required")
      : null,
  );
  const submitting = useRef(false);
  const [is_model_id_submitting, set_is_model_id_submitting] = useState(false); // 两个编辑入口共用的提交互斥

  const model = props.model;
  const name_readonly = props.readonly || model.group === "llm_preset";
  const protocols = MODEL_PROTOCOLS.filter((protocol) =>
    props.provider
      ? supports_provider_protocol(props.provider, protocol)
      : protocol === model.protocol,
  );
  const speed_levels: readonly ModelSpeedLevel[] = supports_model_speed_level(model.protocol)
    ? MODEL_SPEED_LEVELS
    : ["DEFAULT"];
  const request_url = build_model_request_url(
    model.api_url,
    model.protocol,
    model.model_id,
    props.provider?.urls[model.protocol],
  );
  const thinking_label = t(MODEL_THINKING_LEVEL_LABEL_KEY[model.thinking.level]);

  /**
   * 项目可能在编辑窗口保持打开时进入锁定态，提交点必须再次守卫。
   * 只有保存成功才结束编辑，失败时保留草稿，错误通知由保存入口负责。
   */
  async function commit_model_id(next_model_id: string): Promise<void> {
    if (props.readonly || submitting.current) {
      return;
    }

    submitting.current = true;
    set_is_model_id_submitting(true);
    try {
      if (await props.onPatch({ model_id: next_model_id })) {
        set_model_id_editor(null);
      }
    } finally {
      submitting.current = false;
      set_is_model_id_submitting(false);
    }
  }

  /** 关闭前先让聚焦中的输入失焦，避免按 Esc 直接卸载时丢失未提交的合法改动。 */
  function handle_close(): void {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    props.onClose();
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
                value={model.name}
                validate={(text) => (text.trim() ? null : t("app.feedback.name_required"))}
                readOnly={name_readonly}
                placeholder={t("model_page.fields.name.placeholder")}
                normalize={(text) => text.trim()}
                onCommit={(name) => props.onPatch({ name })}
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
                value={model.protocol}
                disabled={props.readonly}
                onValueChange={(value) => {
                  const protocol = protocols.find((option) => option === value);
                  if (protocol && protocol !== model.protocol) void props.onPatch({ protocol });
                }}
              >
                <SelectTrigger className="model-page__field model-page__field--md">
                  <SelectValue>{model.protocol}</SelectValue>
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
          {access === "api_key" ? (
            <>
              <SettingCardRow
                variant="group"
                action_width="content"
                title={t("model_page.fields.api_url.title")}
                description={
                  <>
                    {t("model_page.fields.api_url.description")}
                    <Tooltip>
                      <TooltipTrigger
                        render={<span tabIndex={0} className="model-page__request-url" />}
                      >
                        {request_url}
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="break-all">
                        {request_url}
                      </TooltipContent>
                    </Tooltip>
                  </>
                }
                action={
                  <ModelFieldInput
                    preview
                    className="model-page__field model-page__field--lg"
                    value={model.api_url}
                    readOnly={props.readonly}
                    placeholder={t("model_page.fields.api_url.placeholder")}
                    normalize={(text) => text.trim()}
                    onCommit={(api_url) => props.onPatch({ api_url })}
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
                    value={model.api_key}
                    readOnly={props.readonly}
                    placeholder={t("model_page.fields.api_key.placeholder")}
                    validate={(text) =>
                      text.trim() && !/[\r\n]/u.test(text)
                        ? null
                        : t("model_page.feedback.api_key_invalid")
                    }
                    normalize={(text) => text.trim()}
                    onCommit={(api_key) => props.onPatch({ api_key })}
                  />
                }
              />
            </>
          ) : null}

          <SettingCardRow
            variant="group"
            action_width="content"
            title={t("model_page.fields.model_id.title")}
            description={t("model_page.fields.model_id.description", { MODEL: model.model_id })}
            action={
              <div className="model-page__inline-button-group">
                <AppButton
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={props.readonly}
                  onClick={() => {
                    // 输入器每次打开时取当前值，后台快照不会覆盖本次输入。
                    set_model_id_input_value(model.model_id);
                    set_model_id_editor("input");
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
                    set_model_id_editor("selector");
                  }}
                >
                  <RefreshCw data-icon="inline-start" />
                  {t("model_page.action.fetch")}
                </AppButton>
                <AppButton
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={props.test_disabled}
                  onClick={() => {
                    void props.onRequestTestModel();
                  }}
                >
                  <Send data-icon="inline-start" />
                  {t("model_page.action.test")}
                </AppButton>
              </div>
            }
          />

          <SettingCardRow
            variant="group"
            action_width="content"
            title={t("model_page.fields.thinking.title")}
            description={t("model_page.fields.thinking.description")}
            action={
              <Select
                value={model.thinking.level}
                disabled={props.readonly}
                onValueChange={(next_value) => {
                  if (next_value !== model.thinking.level && is_model_thinking_level(next_value))
                    void props.onPatch({ thinking: { level: next_value } });
                }}
              >
                <SelectTrigger className="model-page__field">
                  <SelectValue>{thinking_label}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <LevelOptions
                      levels={model.available_thinking_levels}
                      item={(level) => (
                        <SelectItem value={level}>
                          {t(MODEL_THINKING_LEVEL_LABEL_KEY[level])}
                        </SelectItem>
                      )}
                      separator={<SelectSeparator />}
                      default_hint={t("app.model.thinking_level.default_description")}
                    />
                  </SelectGroup>
                </SelectContent>
              </Select>
            }
          />
          <SettingCardRow
            variant="group"
            action_width="content"
            title={t("model_page.fields.speed.title")}
            description={t("model_page.fields.speed.description")}
            action={
              <Select
                value={model.request.speed_level}
                disabled={props.readonly}
                onValueChange={(value) => {
                  if (value !== model.request.speed_level && is_model_speed_level(value))
                    void props.onPatch({ request: { speed_level: value } });
                }}
              >
                <SelectTrigger className="model-page__field">
                  <SelectValue>{t(SPEED_LABEL_KEYS[model.request.speed_level])}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <LevelOptions
                      levels={speed_levels}
                      item={(level) => (
                        <SelectItem value={level}>{t(SPEED_LABEL_KEYS[level])}</SelectItem>
                      )}
                      separator={<SelectSeparator />}
                      default_hint={t("model_page.fields.speed.default_description")}
                    />
                  </SelectGroup>
                </SelectContent>
              </Select>
            }
          />

          {access === "chatgpt" ? (
            <SettingCardRow
              variant="group"
              action_width="content"
              title={t("model_page.fields.account.title")}
              description={
                email
                  ? t("model_page.fields.account.description", { ACCOUNT: email })
                  : t("model_page.fields.account.disconnected")
              }
              action={
                <AppButton
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void open_link(CHATGPT_USAGE_URL)}
                >
                  <ExternalLink data-icon="inline-start" />
                  {t("model_page.action.view_usage")}
                </AppButton>
              }
            />
          ) : null}
          <ModelThresholdRow
            field="concurrency_limit"
            model={model}
            readonly={props.readonly}
            onPatch={props.onPatch}
          />
          <ModelThresholdRow
            field="rpm_limit"
            model={model}
            readonly={props.readonly}
            onPatch={props.onPatch}
          />
        </SettingsList>
      </AppPageDialog>

      {model_id_editor === "selector" ? (
        <ModelSelectorDialog
          model={model}
          readonly={props.readonly}
          submitting={is_model_id_submitting}
          onConfirm={(next_model_id) => {
            void commit_model_id(next_model_id);
          }}
          onClose={() => {
            set_model_id_editor(null);
          }}
        />
      ) : null}

      <AppPageDialog
        open={model_id_editor === "input"}
        initialFocus={id_validation.input.ref}
        size="sm"
        submitting={is_model_id_submitting}
        onClose={() => {
          set_model_id_editor(null);
        }}
        primaryAction={{
          label: t("app.action.confirm"),
          shortcut: "submit",
          disabled: props.readonly,
          onSelect: () => {
            if (id_validation.accept()) return commit_model_id(model_id_input_value.trim());
          },
        }}
      >
        <ValidatedInput
          {...id_validation.input}
          className="model-page__field model-page__field--full"
          value={model_id_input_value}
          readOnly={props.readonly || is_model_id_submitting}
          placeholder={t("model_page.fields.model_id.placeholder")}
          onChange={(event) => {
            set_model_id_input_value(event.target.value);
          }}
        />
      </AppPageDialog>
    </>
  );
}
