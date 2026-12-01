import { LoaderCircle } from "lucide-react";
import { useMemo, useState, type JSX } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Input } from "@frontend/shadcn/input";
import { AppButton } from "@frontend/widgets/app-button";
import { useDebouncedValue } from "@frontend/widgets/interactions/use-debounce";

/** 供应商按显示名称筛选，模型目录按型号筛选；选择结果始终使用原始 ID。 */
export function FilterableOptionList<Id extends string>(props: {
  options: readonly { id: Id; label: string }[];
  placeholder: string;
  disabled: boolean;
  selectedId?: Id;
  loading?: boolean;
  onSelect: (id: Id) => void | Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const [filter_text, set_filter_text] = useState("");
  const keyword = useDebouncedValue(filter_text).trim().toLowerCase();
  const filtered_options = useMemo(
    () =>
      keyword
        ? props.options.filter((option) => option.label.toLowerCase().includes(keyword))
        : props.options,
    [keyword, props.options],
  );
  return (
    <div className="model-page__selector-body">
      <Input
        autoFocus
        className="model-page__field model-page__field--full"
        value={filter_text}
        placeholder={props.placeholder}
        onChange={(event) => {
          set_filter_text(event.target.value);
        }}
      />

      <div className="model-page__selector-list">
        {props.loading ? (
          <div className="model-page__selector-loading">
            <LoaderCircle className="animate-spin" />
            <span>{t("model_page.dialog.selector.loading")}</span>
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
                size="sm"
                className="model-page__selector-item"
                data-selected={option.id === props.selectedId ? "true" : undefined}
                aria-pressed={
                  props.selectedId === undefined ? undefined : option.id === props.selectedId
                }
                disabled={props.disabled}
                onClick={() => {
                  void props.onSelect(option.id);
                }}
              >
                {option.label}
              </AppButton>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
