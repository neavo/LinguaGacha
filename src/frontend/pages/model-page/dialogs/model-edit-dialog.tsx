import type { JSX } from "react";

import type { ModelAuthMode } from "@domain/model";
import { normalize_model_agent_config, type ModelAgentConfig } from "@domain/model-agent";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import { parse_bounded_setting_number_draft } from "@frontend/features/settings-editor/setting-number-draft";
import { Card, CardContent, CardDescription, CardTitle } from "@frontend/shadcn/card";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { BooleanSegmentedToggle } from "@frontend/widgets/boolean-segmented-toggle";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import type { ProviderModelEntrySnapshot, ProviderModelPatch } from "@shared/model-page";
import { blur_active_element } from "../types";
import { ModelFieldInput } from "./model-field-input";
import { RequestJsonCard } from "./request-json-editor";

type ModelEditDialogSection = "concurrency" | "advanced";

type ModelEditDialogProps = {
  section: ModelEditDialogSection;
  auth: ModelAuthMode;
  model: ProviderModelEntrySnapshot;
  readonly: boolean;
  onPatch: (patch: ProviderModelPatch) => Promise<boolean>;
  onAgentLimitsAdjusted: () => void;
  onClose: () => void;
};

type AgentLimitFieldName = keyof ModelAgentConfig;

const NUMERIC_LIMIT_MIN = 0; // 阈值与 Agent 容量统一非负下限（切块 0 表示逐条，其余 0 表示自动）
const NUMERIC_LIMIT_MAX = 9_999_999; // 阈值与 Agent 容量统一界面校验上限

// 并发限制弹窗仅保留并发数与 RPM 两项限流配置。
const CONCURRENCY_FIELDS = [
  {
    field_name: "concurrency_limit",
    title_key: "model_page.fields.concurrency_limit.title",
    description_key: "model_page.fields.concurrency_limit.description",
  },
  {
    field_name: "rpm_limit",
    title_key: "model_page.fields.rpm_limit.title",
    description_key: "model_page.fields.rpm_limit.description",
  },
] as const;

// 切块 Token 阈值归属高级设置；`output_token_limit` 仅 `key` 模式下可见。
const TOKEN_THRESHOLD_FIELDS = [
  {
    field_name: "input_token_limit",
    title_key: "model_page.fields.input_token_limit.title",
    description_key: "model_page.fields.input_token_limit.description",
    key_only: false,
  },
  {
    field_name: "output_token_limit",
    title_key: "model_page.fields.output_token_limit.title",
    description_key: "model_page.fields.output_token_limit.description",
    key_only: true,
  },
] as const;

// Agent 容量字段成组提交，由领域规则保证压缩预留空间。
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

// 采样参数字段配置（仅 `key` 模式可编辑）。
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
] as const;

/**
 * 单模型分段编辑弹窗：
 * - `concurrency`：并发任务数限制与每分钟请求数限制（md 紧凑弹窗）；
 * - `advanced`：Token 切块限制、Agent 容量、采样参数与自定义请求头/请求体。
 */
export function ModelEditDialog(props: ModelEditDialogProps): JSX.Element {
  const { t } = useI18n();
  const { auth, model } = props;
  const agent_limits_managed = auth === "agyacp"; // ACP 容量由本机 CLI 托管，只读展示
  // ACP 读取后端托管快照 `agent_limits`，其余模式编辑用户持久化字段 `agent`。
  const agent_limit_values = agent_limits_managed ? model.agent_limits : model.agent;

  /** 校验整数或小数范围草稿并返回本地化提示。 */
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

  /** 按领域压缩预留规则规范化 Agent 容量；有自动修正时提示用户，无实际变化则免提交。 */
  async function commit_agent_limit(field: AgentLimitFieldName, text: string): Promise<boolean> {
    const { config, adjusted } = normalize_model_agent_config({
      ...model.agent,
      [field]: Number(text),
    });
    if (adjusted) props.onAgentLimitsAdjusted();
    if (
      config.context_window === model.agent.context_window &&
      config.max_output_tokens === model.agent.max_output_tokens
    ) {
      return true;
    }
    return props.onPatch({ agent: config });
  }

  /** 关闭前先让聚焦中的输入失焦，避免按 Esc 直接卸载时丢失未提交的合法改动。 */
  function handle_close(): void {
    blur_active_element();
    props.onClose();
  }

  /** 渲染单个非负整数设置行，供限流阈值与 Agent 容量共用。 */
  function render_integer_row(options: {
    key: string;
    title_key: LocaleKey;
    description_key: LocaleKey;
    value: number;
    disabled: boolean;
    onCommit: (text: string) => Promise<boolean>;
  }): JSX.Element {
    const title = t(options.title_key);
    return (
      <SettingCardRow
        variant="group"
        key={options.key}
        title={title}
        description={t(options.description_key)}
        action={
          <ModelFieldInput
            className="model-page__field"
            aria-label={title}
            type="number"
            min={NUMERIC_LIMIT_MIN}
            max={NUMERIC_LIMIT_MAX}
            step={1}
            inputMode="numeric"
            disabled={options.disabled}
            value={String(options.value)}
            validate={(text) => validate_number(text, NUMERIC_LIMIT_MIN, NUMERIC_LIMIT_MAX, true)}
            normalize={(text) => String(Number(text))}
            onCommit={options.onCommit}
          />
        }
      />
    );
  }

  return (
    <AppPageDialog
      open
      initialFocus="popup"
      size={props.section === "concurrency" ? "md" : "viewport"}
      onClose={handle_close}
      bodyClassName="overflow-hidden p-0"
    >
      <SettingsList>
        {props.section === "concurrency" ? (
          CONCURRENCY_FIELDS.map((field) =>
            render_integer_row({
              key: field.field_name,
              title_key: field.title_key,
              description_key: field.description_key,
              value: model.threshold[field.field_name],
              disabled: props.readonly,
              onCommit: (text) =>
                props.onPatch({ threshold: { [field.field_name]: Number(text) } }),
            }),
          )
        ) : (
          <>
            {TOKEN_THRESHOLD_FIELDS.filter((field) => !field.key_only || auth === "key").map(
              (field) =>
                render_integer_row({
                  key: field.field_name,
                  title_key: field.title_key,
                  description_key: field.description_key,
                  value: model.threshold[field.field_name],
                  disabled: props.readonly,
                  onCommit: (text) =>
                    props.onPatch({ threshold: { [field.field_name]: Number(text) } }),
                }),
            )}

            {AGENT_LIMIT_FIELDS.map((field) =>
              render_integer_row({
                key: field.field_name,
                title_key: field.title_key,
                description_key: field.description_key,
                value: agent_limit_values[field.field_name],
                disabled: props.readonly || agent_limits_managed,
                onCommit: (text) => commit_agent_limit(field.field_name, text),
              }),
            )}

            {/* 仅 `key` 模式开放采样参数覆写，`siwc` / `agyacp` 由上游托管 */}
            {auth === "key"
              ? GENERATION_FIELD_CONFIGS.map((field_config) => {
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
                                      Math.round(Number(text) / field_config.step) *
                                      field_config.step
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
                })
              : null}

            {/* 除 ACP 外均开放自定义请求头与请求体，输入框常驻展示并随开关切换只读态 */}
            {auth !== "agyacp" ? (
              <>
                <RequestJsonCard
                  title={t("model_page.fields.extra_headers.title")}
                  description={t("model_page.fields.extra_headers.description")}
                  placeholder={t("model_page.fields.extra_headers.placeholder")}
                  invalid_message={t("model_page.feedback.json_format_error")}
                  enabled={model.request.extra_headers_custom_enable}
                  value={model.request.extra_headers}
                  readonly={props.readonly}
                  onToggle={(next_value) => {
                    void props.onPatch({ request: { extra_headers_custom_enable: next_value } });
                  }}
                  onCommit={(value) => props.onPatch({ request: { extra_headers: value } })}
                />

                <RequestJsonCard
                  title={t("model_page.fields.extra_body.title")}
                  description={t("model_page.fields.extra_body.description")}
                  placeholder={t("model_page.fields.extra_body.placeholder")}
                  invalid_message={t("model_page.feedback.json_format_error")}
                  enabled={model.request.extra_body_custom_enable}
                  value={model.request.extra_body}
                  readonly={props.readonly}
                  onToggle={(next_value) => {
                    void props.onPatch({ request: { extra_body_custom_enable: next_value } });
                  }}
                  onCommit={(value) => props.onPatch({ request: { extra_body: value } })}
                />
              </>
            ) : null}
          </>
        )}
      </SettingsList>
    </AppPageDialog>
  );
}
