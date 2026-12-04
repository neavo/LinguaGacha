import { MultiSelectOptionDialog } from "./filterable-option-dialog";
import { type JSX, useEffect, useEffectEvent, useMemo, useState } from "react";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import type { AvailableModel, ModelListResult } from "@shared/model-catalog";

type ModelSelectorDialogProps = {
  provider_id: string;
  existing_model_ids: ReadonlySet<string>;
  readonly: boolean;
  submitting: boolean;
  onConfirm: (model_ids: string[]) => void | Promise<void>;
  onClose: () => void;
};

/** 每次打开时按供应商连接查询远端模型列表，采用多选追加新增语义。 */
export function ModelSelectorDialog(props: ModelSelectorDialogProps): JSX.Element {
  const { t } = useI18n();
  const { provider_id } = props;
  const [available_models, set_available_models] = useState<readonly AvailableModel[]>();

  // 通过 useEffectEvent 隔离翻译函数引用，避免切换界面语言时重拉远端列表。
  const report_error = useEffectEvent((error: unknown) =>
    push_error_toast(t("app.feedback.read_failed"), error),
  );
  useEffect(() => {
    let active = true; // 切换目标或关闭后，迟到的结果和失败通知都要丢弃
    api_fetch<ModelListResult>("/api/models/providers/list-available", { provider_id })
      .then((payload) => {
        if (active) set_available_models(payload.models);
      })
      .catch((error: unknown) => {
        if (active) {
          set_available_models([]);
          report_error(error);
        }
      });
    return () => {
      active = false;
    };
  }, [provider_id]);

  const options = useMemo(
    () => available_models?.map(({ id }) => ({ id, label: id })),
    [available_models],
  );

  return (
    <MultiSelectOptionDialog
      options={options}
      existing_ids={props.existing_model_ids}
      readonly={props.readonly}
      submitting={props.submitting}
      onConfirm={props.onConfirm}
      onClose={props.onClose}
    />
  );
}
