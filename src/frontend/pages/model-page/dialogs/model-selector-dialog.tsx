import { FilterableOptionDialog } from "./filterable-option-dialog";
import { type JSX, useEffect, useEffectEvent, useMemo, useState } from "react";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import type { ModelEntrySnapshot } from "@frontend/pages/model-page/types";
import type { AvailableModel, ModelListResult } from "@shared/model-catalog";

type ModelSelectorDialogProps = {
  model: ModelEntrySnapshot;
  readonly: boolean;
  submitting: boolean;
  onConfirm: (model_id: string) => void;
  onClose: () => void;
};

/** 每次打开时按配置条目查询模型目录。 */
export function ModelSelectorDialog(props: ModelSelectorDialogProps): JSX.Element {
  const { t } = useI18n();
  const config_id = props.model.id; // 配置条目 ID，查询目录时使用，区别于待编辑的 `model_id`
  const [available_models, set_available_models] = useState<readonly AvailableModel[]>();

  const report_error = useEffectEvent((error: unknown) =>
    push_error_toast(t("app.feedback.read_failed"), error),
  );
  useEffect(() => {
    let active = true; // 切换目标或关闭后，迟到的结果和失败通知都要丢弃
    api_fetch<ModelListResult>("/api/models/list-available", { model_id: config_id })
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
  }, [config_id]);

  const options = useMemo(
    () => available_models?.map(({ id }) => ({ id, label: id })),
    [available_models],
  );
  return (
    <FilterableOptionDialog
      options={options}
      initialId={props.model.model_id}
      readonly={props.readonly}
      submitting={props.submitting}
      onConfirm={props.onConfirm}
      onClose={props.onClose}
    />
  );
}
