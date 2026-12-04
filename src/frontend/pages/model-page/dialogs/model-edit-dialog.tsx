import type { JSX } from "react";

import {
  MODEL_SPEED_LEVELS,
  is_model_speed_level,
  is_model_thinking_level,
  supports_model_speed_level,
  type ModelSpeedLevel,
} from "@domain/model";
import { normalize_model_agent_config, type ModelAgentConfig } from "@domain/model-agent";
import { useI18n } from "@frontend/app/locale/locale-context";
import { LevelOptions } from "@frontend/features/model-selection/level-options";
import { MODEL_THINKING_LEVEL_LABEL_KEY } from "@frontend/features/model-selection/model-selection-meta";
import { parse_bounded_setting_number_draft } from "@frontend/features/settings-editor/setting-number-draft";
import { Card, CardContent, CardDescription, CardTitle } from "@frontend/shadcn/card";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@frontend/shadcn/select";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { BooleanSegmentedToggle } from "@frontend/widgets/boolean-segmented-toggle";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import type {
  ProviderEntrySnapshot,
  ProviderModelEntrySnapshot,
  ProviderModelPatch,
} from "@shared/model-page";
import { MODEL_SPEED_LEVEL_LABEL_KEY, blur_active_element } from "../types";
import { ModelFieldInput } from "./model-field-input";
import { CollapsibleRequestJsonCard } from "./request-json-editor";

type ModelEditDialogProps = {
  provider: ProviderEntrySnapshot;
  model: ProviderModelEntrySnapshot;
  readonly: boolean;
  onPatch: (patch: ProviderModelPatch) => Promise<boolean>;
  onAgentLimitsAdjusted: () => void;
  onClose: () => void;
};

type GenerationFieldName = "top_p" | "temperature";
type AgentLimitFieldName = keyof ModelAgentConfig;

const NUMERIC_LIMIT_MIN = 0; // 阈值与 Agent 容量统一非负下限（0 表示自动）
const NUMERIC_LIMIT_MAX = 9_999_999; // 阈值与 Agent 容量统一界面校验上限

// 单模型调度与切块阈值字段；`output_token_limit` 仅 api_key 模式下可见。
const THRESHOLD_FIELDS = [
  {
    field_name: "concurrency_limit",
    title_key: "model_page.fields.concurrency_limit.title",
    description_key: "model_page.fields.concurrency_limit.description",
    api_key_only: false,
  },
  {
    field_name: "rpm_limit",
    title_key: "model_page.fields.rpm_limit.title",
    description_key: "model_page.fields.rpm_limit.description",
    api_key_only: false,
  },
  {
    field_name: "input_token_limit",
    title_key: "model_page.fields.input_token_limit.title",
    description_key: "model_page.fields.input_token_limit.description",
    api_key_only: false,
  },
  {
    field_name: "output_token_limit",
    title_key: "model_page.fields.output_token_limit.title",
    description_key: "model_page.fields.output_token_limit.description",
    api_key_only: true,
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

// 采样参数字段配置（仅 api_key 模式可编辑）。
const GENERATION_FIELD_CONFIGS = [
  {
    field_name: "top_p" as GenerationFieldName,
    title_key: "model_page.fields.top_p.title" as const,
    description_key: "model_page.fields.top_p.description" as const,
    enabled_key: "top_p_custom_enable" as const,
    min: 0,
    max: 1,
    step: 0.01,
  },
  {
    field_name: "temperature" as GenerationFieldName,
    title_key: "model_page.fields.temperature.title" as const,
    description_key: "model_page.fields.temperature.description" as const,
    enabled_key: "temperature_custom_enable" as const,
    min: 0,
    max: 2,
    step: 0.01,
  },
] as const;

/**
 * 集中编辑单个模型的全部属性（含 model_id、思考/速度、阈值、Agent 容量、采样与请求体）。
 * 按 `provider.auth` 收窄可见/可编辑区块：非 api_key 隐藏输出上限与采样参数，ACP 禁用容量并隐藏请求体。
 */
export function ModelEditDialog(props: ModelEditDialogProps): JSX.Element {
  const { t } = useI18n();
  const { provider, model } = props;
  const auth = provider.auth;
  const agent_limits_managed = auth === "antigravity_acp"; // ACP 容量由本机 CLI 托管，只读展示
  const agent_limit_values = agent_limits_managed ? model.agent_limits : model.agent;
  const speed_supported = supports_model_speed_level(provider.protocol);
  const speed_levels: readonly ModelSpeedLevel[] = speed_supported
    ? MODEL_SPEED_LEVELS
    : ["DEFAULT"]; // 非 Responses 协议仅暴露保持默认
  const effective_speed: ModelSpeedLevel = speed_supported ? model.request.speed_level : "DEFAULT";
  const thinking_label = t(MODEL_THINKING_LEVEL_LABEL_KEY[model.thinking.level]);
  const sibling_model_ids = new Set(
    provider.models.filter((item) => item.id !== model.id).map((item) => item.model_id),
  ); // 同供应商其余模型的 model_id 集合，用于改名判重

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

  return (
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
          title={t("model_page.fields.model_id.title")}
          description={t("model_page.fields.model_id.description")}
          action={
            <ModelFieldInput
              className="model-page__field model-page__field--lg"
              value={model.model_id}
              readOnly={props.readonly}
              placeholder={t("model_page.fields.model_id.placeholder")}
              validate={(text) => {
                const trimmed = text.trim();
                if (!trimmed) return t("model_page.feedback.model_id_required");
                if (sibling_model_ids.has(trimmed))
                  return t("model_page.feedback.model_id_duplicated");
                return null;
              }}
              normalize={(text) => text.trim()}
              onCommit={(model_id) => props.onPatch({ model_id })}
            />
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
                if (next_value !== model.thinking.level && is_model_thinking_level(next_value)) {
                  void props.onPatch({ thinking: { level: next_value } });
                }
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
              value={effective_speed}
              disabled={props.readonly}
              onValueChange={(value) => {
                if (value !== effective_speed && is_model_speed_level(value)) {
                  void props.onPatch({ request: { speed_level: value } });
                }
              }}
            >
              <SelectTrigger className="model-page__field">
                <SelectValue>{t(MODEL_SPEED_LEVEL_LABEL_KEY[effective_speed])}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <LevelOptions
                    levels={speed_levels}
                    item={(level) => (
                      <SelectItem value={level}>{t(MODEL_SPEED_LEVEL_LABEL_KEY[level])}</SelectItem>
                    )}
                    separator={<SelectSeparator />}
                    default_hint={t("model_page.fields.speed.default_description")}
                  />
                </SelectGroup>
              </SelectContent>
            </Select>
          }
        />

        {THRESHOLD_FIELDS.filter((field) => !field.api_key_only || auth === "api_key").map(
          (field_config) => {
            const title = t(field_config.title_key);
            return (
              <SettingCardRow
                variant="group"
                key={field_config.field_name}
                title={title}
                description={t(field_config.description_key)}
                action={
                  <ModelFieldInput
                    className="model-page__field"
                    aria-label={title}
                    type="number"
                    min={NUMERIC_LIMIT_MIN}
                    max={NUMERIC_LIMIT_MAX}
                    step={1}
                    disabled={props.readonly}
                    value={String(model.threshold[field_config.field_name])}
                    validate={(text) =>
                      validate_number(text, NUMERIC_LIMIT_MIN, NUMERIC_LIMIT_MAX, true)
                    }
                    normalize={(text) => String(Number(text))}
                    onCommit={(text) =>
                      props.onPatch({ threshold: { [field_config.field_name]: Number(text) } })
                    }
                  />
                }
              />
            );
          },
        )}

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
                min={NUMERIC_LIMIT_MIN}
                max={NUMERIC_LIMIT_MAX}
                step={1}
                inputMode="numeric"
                value={String(agent_limit_values[field_config.field_name])}
                disabled={props.readonly || agent_limits_managed}
                aria-label={t(field_config.title_key)}
                validate={(text) =>
                  validate_number(text, NUMERIC_LIMIT_MIN, NUMERIC_LIMIT_MAX, true)
                }
                normalize={(text) => String(Number(text))}
                onCommit={(text) => commit_agent_limit(field_config.field_name, text)}
              />
            }
          />
        ))}

        {auth === "api_key"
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
            })
          : null}

        {auth !== "antigravity_acp" ? (
          <CollapsibleRequestJsonCard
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
        ) : null}
      </SettingsList>
    </AppPageDialog>
  );
}
