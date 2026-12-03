import { ExternalLink, Send } from "lucide-react";
import { valid_search_key } from "@domain/search";
import type { SearchModelEntrySnapshot } from "@shared/model-page";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { AppButton } from "@frontend/widgets/app-button";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";
import { Input } from "@frontend/shadcn/input";
import { ModelFieldInput } from "./model-field-input";

/** 关闭前触发失焦提交，让最新密钥进入页面写队列。 */
export function SearchBasicSettingsDialog(props: {
  model: SearchModelEntrySnapshot;
  readonly: boolean;
  test_disabled: boolean;
  on_save: (key: string) => Promise<boolean>;
  on_test: () => void;
  on_close: () => void;
}) {
  const { t } = useI18n();
  const open_link = useExternalLink();
  return (
    <AppPageDialog
      open
      size="viewport"
      initialFocus="popup"
      bodyClassName="overflow-hidden p-0"
      onClose={() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        props.on_close();
      }}
    >
      <SettingsList>
        <SettingCardRow
          variant="group"
          action_width="content"
          title={t("model_page.fields.name.title")}
          description={t("model_page.fields.name.description")}
          action={
            <Input
              className="model-page__field model-page__field--md"
              value={props.model.name}
              readOnly
            />
          }
        />
        <SettingCardRow
          variant="group"
          action_width="content"
          title={t("model_page.fields.api_key.title")}
          description={t("model_page.fields.api_key.description")}
          action={
            <div className="model-page__inline-button-group">
              <ModelFieldInput
                preview
                className="model-page__search-key"
                value={props.model.api_key}
                readOnly={props.readonly}
                validate={(value) =>
                  valid_search_key(value) ? null : t("model_page.feedback.api_key_invalid")
                }
                normalize={(value) => value.trim()}
                onCommit={props.on_save}
              />
              <AppButton variant="outline" disabled={props.test_disabled} onClick={props.on_test}>
                <Send data-icon="inline-start" />
                {t("model_page.action.test")}
              </AppButton>
            </div>
          }
        />
        <SettingCardRow
          variant="group"
          action_width="content"
          title={t("model_page.fields.docs.title")}
          description={props.model.docs_url}
          action={
            <AppButton variant="outline" size="sm" onClick={() => open_link(props.model.docs_url)}>
              <ExternalLink data-icon="inline-start" />
              {t("app.action.open")}
            </AppButton>
          }
        />
      </SettingsList>
    </AppPageDialog>
  );
}
