import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { LoaderCircle } from "lucide-react";
import { useMemo, useState, type JSX, type ReactNode } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Input } from "@frontend/widgets/input";
import { AppButton } from "@frontend/widgets/app-button";
import { useDebouncedValue } from "@frontend/widgets/interactions/use-debounce";

/** 筛选选项列表的最小条目模型。 */
export type FilterableOption<Id extends string> = {
  id: Id;
  label: string;
  icon?: ReactNode;
};

/** 单选与多选筛选弹窗共用的搜索框、加载/空态与弹窗外壳。 */
function OptionDialogShell<Id extends string>(props: {
  options: readonly FilterableOption<Id>[] | undefined; // undefined 表示目录仍在加载
  submitting: boolean;
  confirm_disabled: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  renderOption: (option: FilterableOption<Id>) => ReactNode;
}): JSX.Element {
  const { t } = useI18n();
  const [filter_text, set_filter_text] = useState("");
  const keyword = useDebouncedValue(filter_text).trim().toLowerCase();
  const filtered_options = useMemo(
    () =>
      keyword
        ? props.options?.filter((option) => option.label.toLowerCase().includes(keyword))
        : props.options,
    [keyword, props.options],
  );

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
        disabled: props.confirm_disabled,
        onSelect: props.onConfirm,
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
                {filtered_options.map((option) => props.renderOption(option))}
              </div>
            )}
          </div>
        </div>
      </SettingsList>
    </AppPageDialog>
  );
}

/** 按显示名称筛选；单选确认时提交原始 ID，取消时随弹窗丢弃草稿。 */
export function FilterableOptionDialog<Id extends string>(props: {
  options: readonly FilterableOption<Id>[] | undefined; // undefined 表示目录仍在加载
  readonly?: boolean;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (id: Id) => void | Promise<void>;
}): JSX.Element {
  const [selected_id, set_selected_id] = useState<Id | undefined>(undefined);
  const selected = props.options?.find((option) => option.id === selected_id); // 隐藏的选项仍可确认

  return (
    <OptionDialogShell
      options={props.options}
      submitting={props.submitting}
      confirm_disabled={!selected || props.readonly === true}
      onClose={props.onClose}
      onConfirm={() => selected && props.onConfirm(selected.id)}
      renderOption={(option) => (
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
      )}
    />
  );
}

/** 追加新增语义的多选筛选列表：已存在项标为已添加且锁定，搜索隐藏不丢失已勾选项。 */
export function MultiSelectOptionDialog<Id extends string>(props: {
  options: readonly FilterableOption<Id>[] | undefined; // undefined 表示远端列表仍在加载
  existing_ids: ReadonlySet<Id>;
  readonly?: boolean;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (ids: Id[]) => void | Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const [selected_ids, set_selected_ids] = useState<ReadonlySet<Id>>(() => new Set());

  // 按远端列表顺序提取有效新增项，自动过滤在途同步后已存在的模型。
  const pending_ids = useMemo(() => {
    if (!props.options) return [] as Id[];
    return props.options
      .filter((option) => selected_ids.has(option.id) && !props.existing_ids.has(option.id))
      .map((option) => option.id);
  }, [props.existing_ids, props.options, selected_ids]);

  /** 切换未添加项的选中状态。 */
  function toggle_option(id: Id): void {
    set_selected_ids((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <OptionDialogShell
      options={props.options}
      submitting={props.submitting}
      confirm_disabled={pending_ids.length === 0 || props.readonly === true}
      onClose={props.onClose}
      onConfirm={() => {
        if (pending_ids.length > 0) return props.onConfirm(pending_ids);
      }}
      renderOption={(option) => {
        const already_added = props.existing_ids.has(option.id);
        const selected = !already_added && selected_ids.has(option.id);
        return (
          <AppButton
            key={option.id}
            type="button"
            variant="outline"
            className="model-page__selector-item"
            aria-pressed={selected}
            data-existing={already_added ? "true" : undefined}
            disabled={already_added || props.readonly || props.submitting}
            onClick={() => toggle_option(option.id)}
          >
            {option.icon}
            <span className="min-w-0 flex-1 truncate text-left">{option.label}</span>
            {already_added ? (
              <span className="model-page__selector-added-tag">
                {t("model_page.dialog.selector.added")}
              </span>
            ) : null}
          </AppButton>
        );
      }}
    />
  );
}
