import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { LoaderCircle } from "lucide-react";
import { useMemo, useState, type JSX, type ReactNode } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Input } from "@frontend/shadcn/input";
import { AppButton } from "@frontend/widgets/app-button";
import { useDebouncedValue } from "@frontend/widgets/interactions/use-debounce";

/** 按显示名称筛选；确认时提交原始 ID，取消时随弹窗丢弃草稿。 */
export function FilterableOptionDialog<Id extends string>(props: {
  options: readonly { id: Id; label: string; icon?: ReactNode }[] | undefined; // undefined 表示目录仍在加载。
  readonly?: boolean;
  submitting: boolean;
  initialId?: Id;
  onClose: () => void;
  onConfirm: (id: Id) => void | Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const [filter_text, set_filter_text] = useState("");
  const [selected_id, set_selected_id] = useState(props.initialId);
  const keyword = useDebouncedValue(filter_text).trim().toLowerCase();
  const filtered_options = useMemo(
    () =>
      keyword
        ? props.options?.filter((option) => option.label.toLowerCase().includes(keyword))
        : props.options,
    [keyword, props.options],
  );
  const selected = props.options?.find((option) => option.id === selected_id); // 隐藏的选项仍可确认。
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
        disabled: !selected || props.readonly === true,
        onSelect: () => selected && props.onConfirm(selected.id),
      }}
    >
      <SettingsList>
        <div className="model-page__selector-body">
          <Input
            autoFocus
            className="model-page__field model-page__field--full"
            value={filter_text}
            placeholder={t("model_page.dialog.selector.search_placeholder")}
            onChange={(event) => {
              set_filter_text(event.target.value);
            }}
          />

          <div className="model-page__selector-list">
            {filtered_options === undefined ? (
              <div className="model-page__selector-loading">
                <LoaderCircle className="animate-spin" />
                <span>{t("app.action.loading")}</span>
              </div>
            ) : filtered_options.length === 0 ? (
              <div className="model-page__selector-empty" role="status">
                {t("model_page.dialog.selector.empty")}
              </div>
            ) : (
              <div className="model-page__selector-options">
                {filtered_options.map((option) => (
                  <AppButton
                    key={option.id}
                    type="button"
                    variant="outline"
                    className="model-page__selector-item"
                    aria-pressed={option.id === selected_id}
                    disabled={props.readonly || props.submitting}
                    onClick={() => {
                      set_selected_id(option.id);
                    }}
                  >
                    {option.icon}
                    {option.label}
                  </AppButton>
                ))}
              </div>
            )}
          </div>
        </div>
      </SettingsList>
    </AppPageDialog>
  );
}
