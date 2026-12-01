import { FilterableOptionList } from "../components/filterable-option-list";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { type JSX, useEffect, useState } from "react";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import type { ModelEntrySnapshot } from "@frontend/pages/model-page/types";
import type { AvailableModel, ModelListResult } from "@shared/model-catalog";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";

type ModelSelectorDialogProps = {
  model: ModelEntrySnapshot;
  readonly: boolean;
  submitting: boolean;
  onConfirm: (model_id: string) => void;
  onClose: () => void;
};

/**
 * 只在一次编辑期间挂载：目录、筛选和临时选择随卸载释放，点击列表只改选择，确认才交给调用方保存。
 */
export function ModelSelectorDialog(props: ModelSelectorDialogProps): JSX.Element {
  const { t } = useI18n();
  const config_id = props.model.id; // 配置条目 ID，查询目录时使用，区别于待编辑的 `model_id`
  const [available_models, set_available_models] = useState<readonly AvailableModel[]>([]);
  const [is_loading, set_is_loading] = useState(true);
  // 打开时取当前模型 ID，后台快照刷新不覆盖本次选择；不在目录中时视为未选。
  const [selected_id, set_selected_id] = useState(props.model.model_id);

  useEffect(() => {
    let active = true; // 切换目标或关闭后，迟到的结果和失败通知都要丢弃
    api_fetch<ModelListResult>("/api/models/list-available", { model_id: config_id })
      .then((payload) => {
        if (active) set_available_models(payload.models);
      })
      .catch((error: unknown) => {
        if (active) push_error_toast(t("app.feedback.read_failed"), error);
      })
      .finally(() => {
        if (active) set_is_loading(false);
      });
    return () => {
      active = false;
    };
  }, [config_id, t]);

  // 有效选择以完整目录为准，搜索结果只决定显示范围。
  const has_selection = available_models.some((model) => model.id === selected_id);
  const locked = props.readonly || props.submitting; // 只读或提交期间冻结选择

  return (
    <AppPageDialog
      open
      size="md"
      onClose={props.onClose}
      submitting={props.submitting}
      bodyClassName="overflow-hidden p-0"
      primaryAction={{
        label: t("app.action.confirm"),
        shortcut: "submit",
        disabled: !has_selection || props.readonly,
        onSelect: () => {
          props.onConfirm(selected_id);
        },
      }}
    >
      <SettingsList>
        <FilterableOptionList
          options={available_models.map(({ id }) => ({ id, label: id }))}
          placeholder={t("model_page.dialog.selector.search_placeholder")}
          loading={is_loading}
          selectedId={selected_id}
          disabled={locked}
          onSelect={set_selected_id}
        />
      </SettingsList>
    </AppPageDialog>
  );
}
