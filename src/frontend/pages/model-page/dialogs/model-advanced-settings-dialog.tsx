import { parse_bounded_setting_number_draft } from "@frontend/features/settings-editor/setting-number-draft";
import { ANTIGRAVITY_AUTO_CONCURRENCY, get_model_access } from "@domain/model";
import { is_json_record, type JsonRecord } from "@domain/json";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { ModelFieldInput } from "./model-field-input";
import { type JSX, useMemo, useState } from "react";

import { normalize_model_agent_config, type ModelAgentConfig } from "@domain/model-agent";
import { useI18n } from "@frontend/app/locale/locale-context";
import type { ModelEntrySnapshot, ModelPatch } from "@shared/model-page";
import { Card, CardContent, CardDescription, CardTitle } from "@frontend/shadcn/card";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { AppEditor } from "@frontend/widgets/app-editor/app-editor";
import { BooleanSegmentedToggle } from "@frontend/widgets/boolean-segmented-toggle";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";

type ModelAdvancedSettingsDialogProps = {
  model: ModelEntrySnapshot;
  readonly: boolean;
  onPatch: (patch: ModelPatch) => Promise<boolean>;
  onAgentLimitsAdjusted: () => void;
  onClose: () => void;
};

type GenerationFieldName = "top_p" | "temperature";
type AgentLimitFieldName = keyof ModelAgentConfig;

const THRESHOLD_INPUT_MIN = 0;
const THRESHOLD_INPUT_MAX = 9_999_999;
const THRESHOLD_FIELDS = [
  "input_token_limit",
  "output_token_limit",
  "concurrency_limit",
  "rpm_limit",
] as const;

/** 两项 Agent 容量共享草稿与提交流程。 */
const AGENT_LIMIT_FIELDS = [
  {
    field_name: "context_window",
    title_key: "model_page.fields.context_window.title",
    description_key: "model_page.fields.context_window.description",
  },
  {
    field_name: "max_output_tokens",
    title_key: "model_page.fields.max_output_tokens.title",
    description_key: "model_page.fields.max_output_tokens.description",
  },
] as const;

type GenerationFieldConfig = {
  field_name: GenerationFieldName;
  title_key: "model_page.fields.top_p.title" | "model_page.fields.temperature.title";
  description_key:
    | "model_page.fields.top_p.description"
    | "model_page.fields.temperature.description";
  enabled_key: "top_p_custom_enable" | "temperature_custom_enable";
  min: number;
  max: number;
  step: number;
};

/** 两个生成参数共用同一渲染与归一流程，差异只保留在字段配置。 */
const GENERATION_FIELD_CONFIGS = [
  {
    field_name: "top_p",
    title_key: "model_page.fields.top_p.title",
    description_key: "model_page.fields.top_p.description",
    enabled_key: "top_p_custom_enable",
    min: 0,
    max: 1,
    step: 0.01,
  },
  {
    field_name: "temperature",
    title_key: "model_page.fields.temperature.title",
    description_key: "model_page.fields.temperature.description",
    enabled_key: "temperature_custom_enable",
    min: 0,
    max: 2,
    step: 0.01,
  },
] as const satisfies readonly GenerationFieldConfig[];

/** 自定义请求 JSON 字段共用编辑、启用与展示配置。 */
const REQUEST_JSON_FIELD_CONFIGS = [
  {
    field_name: "extra_headers",
    enabled_field_name: "extra_headers_custom_enable",
    title_key: "model_page.fields.extra_headers.title",
    description_key: "model_page.fields.extra_headers.description",
    placeholder_key: "model_page.fields.extra_headers.placeholder",
  },
  {
    field_name: "extra_body",
    enabled_field_name: "extra_body_custom_enable",
    title_key: "model_page.fields.extra_body.title",
    description_key: "model_page.fields.extra_body.description",
    placeholder_key: "model_page.fields.extra_body.placeholder",
  },
] as const;

/** 把用户输入收窄为 JSON 对象，空文本等价于空配置。 */
function parse_request_json_text(value: string): JsonRecord | null {
  if (!value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return is_json_record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function format_request_json_text(value: JsonRecord): string {
  return Object.keys(value).length ? JSON.stringify(value, null, 2) : "";
}

/** 保留非法 JSON 草稿，保存结束或外部快照变化后采用权威值。 */
function RequestJsonEditor(props: {
  value: JsonRecord;
  readonly: boolean;
  title: string;
  placeholder: string;
  onCommit: (value: JsonRecord) => Promise<boolean>;
  invalid_message: string;
}) {
  const baseline = useMemo(() => format_request_json_text(props.value), [props.value]);
  const [draft, set_draft] = useState<{
    baseline: string;
    text: string;
    invalid: boolean;
    saving: boolean;
  } | null>(null);
  if (draft && (draft.baseline !== baseline || (props.readonly && !draft.saving))) set_draft(null);
  async function commit() {
    if (!draft || draft.saving || props.readonly) return;
    const value = parse_request_json_text(draft.text);
    if (value === null) {
      set_draft({ ...draft, invalid: true });
      return;
    }
    const formatted = format_request_json_text(value);
    if (formatted === baseline) {
      set_draft(null);
      return;
    }
    const pending = { baseline, text: formatted, invalid: false, saving: true };
    set_draft(pending);
    await props.onCommit(value);
    set_draft((current) => (current === pending ? null : current));
  }
  const locked = props.readonly || draft?.saving === true;
  return (
    <AppEditor
      class_name="model-page__request-editor-control"
      syntax="json"
      value={draft?.text ?? baseline}
      placeholder={props.placeholder}
      aria_label={props.title}
      read_only={locked}
      error_message={draft?.invalid ? props.invalid_message : null}
      on_change={(text) => set_draft({ baseline, text, invalid: false, saving: false })}
      on_blur={locked ? undefined : () => void commit()}
    />
  );
}

/** 编辑任务阈值、Agent 容量及协议支持的请求参数。 */
export function ModelAdvancedSettingsDialog(props: ModelAdvancedSettingsDialogProps): JSX.Element {
  const { t } = useI18n();
  const model = props.model;
  const access = get_model_access(model);
  const [saving_agent_limits, set_saving_agent_limits] = useState(false);

  /** 先验证完整草稿，再由字段按提交精度规范化。 */
  function validate_number(
    text: string,
    min: number,
    max: number,
    integer: boolean,
  ): string | null {
    const value = parse_bounded_setting_number_draft(text, min, max, integer);
    if (value !== null) return null;
    return t(
      integer
        ? "model_page.feedback.integer_range_invalid"
        : "model_page.feedback.decimal_range_invalid",
      { MIN: String(min), MAX: String(max) },
    );
  }

  /** 一项容量可能调整另一项。成组提交完成前保持两项只读。 */
  async function commit_agent_limit(field: AgentLimitFieldName, text: string): Promise<boolean> {
    const { config, adjusted } = normalize_model_agent_config({
      ...model.agent,
      [field]: Number(text),
    });
    if (adjusted) props.onAgentLimitsAdjusted();
    if (
      config.context_window === model.agent.context_window &&
      config.max_output_tokens === model.agent.max_output_tokens
    )
      return true;
    set_saving_agent_limits(true);
    try {
      return await props.onPatch({ agent: config });
    } finally {
      set_saving_agent_limits(false);
    }
  }

  /** 关闭前先让聚焦中的输入失焦，避免按 Esc 直接卸载时丢失未提交的合法改动。 */
  function handle_close(): void {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    props.onClose();
  }

  return (
    <AppPageDialog open size="viewport" onClose={handle_close} bodyClassName="overflow-hidden p-0">
      <SettingsList>
        {THRESHOLD_FIELDS.filter(
          (field) => field !== "output_token_limit" || access === "api_key",
        ).map((field) => (
          <SettingCardRow
            key={field}
            variant="group"
            title={t(`model_page.fields.${field}.title`)}
            description={
              field === "concurrency_limit" && access === "antigravity"
                ? t("model_page.fields.concurrency_limit.fixed_default", {
                    COUNT: String(ANTIGRAVITY_AUTO_CONCURRENCY),
                  })
                : t(`model_page.fields.${field}.description`)
            }
            action={
              <ModelFieldInput
                className="model-page__field"
                aria-label={t(`model_page.fields.${field}.title`)}
                type="number"
                min={THRESHOLD_INPUT_MIN}
                max={THRESHOLD_INPUT_MAX}
                step={1}
                disabled={props.readonly}
                value={String(model.threshold[field])}
                validate={(text) =>
                  validate_number(text, THRESHOLD_INPUT_MIN, THRESHOLD_INPUT_MAX, true)
                }
                normalize={(text) => String(Number(text))}
                onCommit={(text) => props.onPatch({ threshold: { [field]: Number(text) } })}
              />
            }
          />
        ))}

        {AGENT_LIMIT_FIELDS.map((field_config) => (
          <SettingCardRow
            variant="group"
            key={field_config.field_name}
            title={t(field_config.title_key)}
            description={t(field_config.description_key)}
            action={
              <ModelFieldInput
                className="model-page__field"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={String(model.agent[field_config.field_name])}
                disabled={props.readonly}
                readOnly={saving_agent_limits}
                aria-label={t(field_config.title_key)}
                validate={(text) => validate_number(text, 0, Number.MAX_SAFE_INTEGER, true)}
                normalize={(text) => String(Number(text))}
                onCommit={(text) => commit_agent_limit(field_config.field_name, text)}
              />
            }
          />
        ))}

        {access !== "api_key"
          ? null
          : GENERATION_FIELD_CONFIGS.map((field_config) => {
              const current_value = model.generation[field_config.field_name];
              const current_enabled = model.generation[field_config.enabled_key];

              return (
                <Card variant="group" key={field_config.field_name}>
                  <CardContent className="model-page__advanced-card-content">
                    <div className="model-page__advanced-card-head">
                      <div className="model-page__advanced-card-copy">
                        <CardTitle>{t(field_config.title_key)}</CardTitle>
                        <CardDescription>{t(field_config.description_key)}</CardDescription>
                      </div>

                      <div className="model-page__advanced-inline-control">
                        {current_enabled ? (
                          <div className="model-page__advanced-number-field">
                            <ModelFieldInput
                              aria-label={t(field_config.title_key)}
                              type="number"
                              min={field_config.min}
                              max={field_config.max}
                              step={field_config.step}
                              inputMode="decimal"
                              disabled={props.readonly}
                              value={current_value.toFixed(2)}
                              validate={(text) =>
                                validate_number(text, field_config.min, field_config.max, false)
                              }
                              normalize={(text) =>
                                (
                                  Math.round(Number(text) / field_config.step) * field_config.step
                                ).toFixed(2)
                              }
                              onCommit={(text) =>
                                props.onPatch({
                                  generation: { [field_config.field_name]: Number(text) },
                                })
                              }
                            />
                          </div>
                        ) : null}

                        <BooleanSegmentedToggle
                          aria_label={t(field_config.title_key)}
                          value={current_enabled}
                          className="model-page__advanced-toggle-group"
                          stretch
                          disabled={props.readonly}
                          on_value_change={(next_value) => {
                            void props.onPatch({
                              generation: {
                                [field_config.enabled_key]: next_value,
                              },
                            });
                          }}
                        />
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
            })}

        {access !== "antigravity" &&
          REQUEST_JSON_FIELD_CONFIGS.map((field_config) => {
            const enabled = model.request[field_config.enabled_field_name];
            const read_only = props.readonly || !enabled;

            return (
              <Card variant="group" key={field_config.field_name}>
                <CardContent className="model-page__advanced-card-content">
                  <div className="model-page__advanced-card-head">
                    <div className="model-page__advanced-card-copy">
                      <CardTitle>{t(field_config.title_key)}</CardTitle>
                      <CardDescription>{t(field_config.description_key)}</CardDescription>
                    </div>

                    <div className="model-page__advanced-inline-control">
                      <BooleanSegmentedToggle
                        aria_label={t(field_config.title_key)}
                        value={enabled}
                        className="model-page__advanced-toggle-group"
                        stretch
                        disabled={props.readonly}
                        on_value_change={(next_value) => {
                          void props.onPatch({
                            request: {
                              [field_config.enabled_field_name]: next_value,
                            },
                          });
                        }}
                      />
                    </div>
                  </div>

                  <div className="model-page__request-editor">
                    <RequestJsonEditor
                      value={model.request[field_config.field_name]}
                      title={t(field_config.title_key)}
                      placeholder={t(field_config.placeholder_key)}
                      readonly={read_only}
                      invalid_message={t("model_page.feedback.json_format_error")}
                      onCommit={(value) =>
                        props.onPatch({ request: { [field_config.field_name]: value } })
                      }
                    />
                  </div>
                </CardContent>
              </Card>
            );
          })}
      </SettingsList>
    </AppPageDialog>
  );
}
