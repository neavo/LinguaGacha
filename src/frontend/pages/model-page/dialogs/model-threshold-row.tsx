import type { JSX } from "react";
import { ANTIGRAVITY_AUTO_CONCURRENCY, get_model_access } from "@domain/model";
import type { ModelEntrySnapshot, ModelPatch } from "@shared/model-page";
import { useI18n } from "@frontend/app/locale/locale-context";
import { parse_bounded_setting_number_draft } from "@frontend/features/settings-editor/setting-number-draft";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";
import { ModelFieldInput } from "./model-field-input";

const THRESHOLD_INPUT_MIN = 0;
const THRESHOLD_INPUT_MAX = 9_999_999;

/** 基础与高级设置共用阈值编辑规则，每次只提交当前字段。 */
export function ModelThresholdRow(props: {
  model: ModelEntrySnapshot;
  field: keyof ModelEntrySnapshot["threshold"];
  readonly: boolean;
  onPatch: (patch: ModelPatch) => Promise<boolean>;
}): JSX.Element {
  const { model, field } = props;
  const { t } = useI18n();
  const title = t(`model_page.fields.${field}.title`);
  return (
    <SettingCardRow
      variant="group"
      title={title}
      description={
        field === "concurrency_limit" && get_model_access(model) === "antigravity"
          ? t("model_page.fields.concurrency_limit.fixed_default", {
              COUNT: String(ANTIGRAVITY_AUTO_CONCURRENCY),
            })
          : t(`model_page.fields.${field}.description`)
      }
      action={
        <ModelFieldInput
          className="model-page__field"
          aria-label={title}
          type="number"
          min={THRESHOLD_INPUT_MIN}
          max={THRESHOLD_INPUT_MAX}
          step={1}
          disabled={props.readonly}
          value={String(model.threshold[field])}
          validate={(text) => {
            const value = parse_bounded_setting_number_draft(
              text,
              THRESHOLD_INPUT_MIN,
              THRESHOLD_INPUT_MAX,
              true,
            );
            return value === null
              ? t("model_page.feedback.integer_range_invalid", {
                  MIN: String(THRESHOLD_INPUT_MIN),
                  MAX: String(THRESHOLD_INPUT_MAX),
                })
              : null;
          }}
          normalize={(text) => String(Number(text))}
          onCommit={(text) => props.onPatch({ threshold: { [field]: Number(text) } })}
        />
      }
    />
  );
}
