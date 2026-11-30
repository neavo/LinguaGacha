import {
  Ban,
  CircleCheck,
  CircleMinus,
  CopyX,
  Eraser,
  Eye,
  ListChecks,
  ListX,
  PencilLine,
  RefreshCcw,
  TriangleAlert,
} from "lucide-react";
import { type JSX, useMemo, type ReactNode } from "react";

import { ITEM_MANUAL_STATUSES, type ItemManualStatus } from "@domain/item";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  PROOFREADING_STATUS_LABEL_KEY_BY_CODE,
  PROOFREADING_WARNING_LABEL_KEY_BY_CODE,
} from "@frontend/features/proofreading/proofreading-label-keys";
import {
  read_proofreading_warning_codes,
  type ProofreadingWarning,
  type ProofreadingClientItem,
} from "@shared/proofreading/proofreading-types";
import { Badge } from "@frontend/shadcn/badge";
import { Card, CardContent } from "@frontend/shadcn/card";
import { Spinner } from "@frontend/shadcn/spinner";
import {
  AppContextMenuGroup,
  AppContextMenuItem,
  AppContextMenuShortcut,
  AppContextMenuSub,
  AppContextMenuSubContent,
  AppContextMenuSubTrigger,
} from "@frontend/widgets/app-context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import { AppTable } from "@frontend/widgets/app-table/app-table";
import type {
  AppTableColumn,
  AppTableRowModel,
  AppTableScrollAnchor,
  AppTableScrollTarget,
  AppTableSelectionChange,
  AppTableSortState,
} from "@frontend/widgets/app-table/app-table-types";

// 收口校对页状态 Hook 提供的只读展示和行操作入口。
type ProofreadingTableProps = {
  items: ProofreadingClientItem[];
  visible_row_count: number;
  sort_state: AppTableSortState | null;
  selected_row_ids: string[];
  active_row_id: string | null;
  anchor_row_id: string | null;
  retranslating_row_ids: string[];
  readonly: boolean;
  get_row_at_index: (index: number) => ProofreadingClientItem | undefined;
  get_row_id_at_index: (index: number) => string | undefined;
  resolve_row_index: (row_id: string) => number | undefined;
  resolve_row_index_async: (row_id: string) => Promise<number | undefined>;
  resolve_row_ids_range: (range: { start: number; count: number }) => Promise<string[]>;
  on_visible_range_change: (range: { start: number; count: number }) => void;
  scroll_to_row: AppTableScrollTarget | null;
  preserve_scroll_anchor: AppTableScrollAnchor;
  on_sort_change: (next_sort_state: AppTableSortState | null) => void;
  on_selection_change: (payload: AppTableSelectionChange) => void;
  on_selection_error: (error: unknown) => void;
  on_open_edit: (row_id: string) => void;
  on_request_retranslate_row_ids: (row_ids: string[], preferred_row_id?: string | null) => void;
  on_request_clear_translation_row_ids: (
    row_ids: string[],
    preferred_row_id?: string | null,
  ) => void;
  on_request_set_translation_status_row_ids: (
    row_ids: string[],
    status: ItemManualStatus,
    preferred_row_id?: string | null,
  ) => void;
};

type ProofreadingStatusIconTone = "success" | "warning" | "neutral";

// 菜单选择后会恢复焦点，弹窗动作延后一拍以免同轮抢焦点。
function run_after_context_menu_close(action: () => void): void {
  window.setTimeout(action, 0);
}

/** 将条目处理状态映射为当前表格的状态图标。 */
function resolve_status_icon(status: string): typeof CircleCheck | null {
  if (status === "PROCESSED") {
    return CircleCheck;
  }
  if (status === "EXCLUDED") {
    return Ban;
  }
  if (status === "LANGUAGE_SKIPPED") {
    return CircleMinus;
  }
  if (status === "RULE_SKIPPED") {
    return ListX;
  }
  if (status === "DUPLICATED") {
    return CopyX;
  }

  return null;
}

/** 成功突出显示，其余状态使用中性图标色。 */
function resolve_status_icon_tone(status: string): ProofreadingStatusIconTone {
  if (status === "PROCESSED") {
    return "success";
  }

  return "neutral";
}

// 正文负责单行展示，尾部按钮通过表格交互标记独立预览全文。
function ProofreadingTextCell(props: {
  name: string | null;
  text: string;
  label: string; // 复用列标题作为按钮名称，让辅助技术区分原文和译文。
}): JSX.Element {
  return (
    <span className="proofreading-page__table-text-line">
      {props.name === null ? null : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge className="proofreading-page__table-name-badge">
                <span className="proofreading-page__table-name-badge-label">{props.name}</span>
              </Badge>
            }
          />
          <TooltipContent>{props.name}</TooltipContent>
        </Tooltip>
      )}
      <span className="proofreading-page__table-text">
        {props.text.replace(/\r\n|\r|\n/gu, " ↵ ")}
      </span>
      {props.text !== "" && (
        <Tooltip>
          <TooltipTrigger
            render={
              <AppButton
                variant="ghost"
                size="icon-xs"
                className="proofreading-page__text-preview-trigger"
                aria-label={props.label}
                data-app-table-ignore-row-click="true"
                data-app-table-ignore-box-select="true"
              >
                <Eye aria-hidden="true" />
              </AppButton>
            }
          />
          <TooltipContent className="proofreading-page__text-preview">
            <div className="proofreading-page__text-preview-body">{props.text}</div>
          </TooltipContent>
        </Tooltip>
      )}
    </span>
  );
}

/** 状态、警告和重翻共用图标与提示容器，行操作继续由表格拥有。 */
function ProofreadingStatusIndicator(props: {
  tone: ProofreadingStatusIconTone;
  icon: ReactNode;
  label?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={`proofreading-page__status-icon proofreading-page__status-icon--${props.tone}`}
            data-app-table-ignore-box-select="true"
            data-app-table-ignore-row-click="true"
            role={props.label === undefined ? undefined : "status"}
            aria-label={props.label}
          >
            {props.icon}
          </span>
        }
      />
      <TooltipContent>
        <div className="grid gap-1">{props.children}</div>
      </TooltipContent>
    </Tooltip>
  );
}

/** 按状态映射显示图标与提示。 */
function ProofreadingStatusCell(props: {
  status: string;
  warnings: readonly ProofreadingWarning[];
  retranslating: boolean;
}): JSX.Element | null {
  const { t } = useI18n();
  const StatusIcon = resolve_status_icon(props.status);
  const status_label_key =
    PROOFREADING_STATUS_LABEL_KEY_BY_CODE[
      props.status as keyof typeof PROOFREADING_STATUS_LABEL_KEY_BY_CODE
    ];
  const status_label = status_label_key === undefined ? props.status : t(status_label_key);
  if (props.retranslating) {
    const retranslate_label = t("app.tooltip.value", {
      TITLE: t("proofreading_page.fields.status"),
      VALUE: t("proofreading_page.action.retranslate"),
    });
    return (
      <div className="proofreading-page__status-icons">
        <ProofreadingStatusIndicator
          tone="neutral"
          icon={<Spinner className="proofreading-page__status-spinner" />}
          label={retranslate_label}
        >
          <p>{retranslate_label}</p>
        </ProofreadingStatusIndicator>
      </div>
    );
  }
  if (StatusIcon === null && props.warnings.length === 0) return null;
  const warning_label = read_proofreading_warning_codes(props.warnings)
    .map((warning) => {
      const key = PROOFREADING_WARNING_LABEL_KEY_BY_CODE[warning];
      return key === undefined ? warning : t(key);
    })
    .join(" | ");
  return (
    <div className="proofreading-page__status-icons">
      {StatusIcon && (
        <ProofreadingStatusIndicator
          tone={resolve_status_icon_tone(props.status)}
          icon={<StatusIcon />}
        >
          <p>
            {t("app.tooltip.value", {
              TITLE: t("proofreading_page.fields.status"),
              VALUE: status_label,
            })}
          </p>
        </ProofreadingStatusIndicator>
      )}
      {props.warnings.length > 0 && (
        <ProofreadingStatusIndicator tone="warning" icon={<TriangleAlert />}>
          <p>
            {t("app.tooltip.value", {
              TITLE: t("proofreading_page.tooltip.warning_title"),
              VALUE: warning_label,
            })}
          </p>
        </ProofreadingStatusIndicator>
      )}
    </div>
  );
}

// 把校对页远端窗口模型适配给通用 `AppTable`。
export function ProofreadingTable(props: ProofreadingTableProps): JSX.Element {
  const { t } = useI18n();
  // 让状态列 O(1) 判断行级重翻状态。
  const retranslating_row_id_set = useMemo(() => {
    return new Set(props.retranslating_row_ids);
  }, [props.retranslating_row_ids]);
  // 表格通过行身份和位置读取远端窗口，查询视图身份由校对页维护。
  const row_model = useMemo<AppTableRowModel<ProofreadingClientItem>>(() => {
    return {
      row_count: props.visible_row_count,
      loaded_row_ids: props.items.map((item) => item.row_id),
      get_row_at_index: props.get_row_at_index,
      get_row_id_at_index: props.get_row_id_at_index,
      resolve_row_index: props.resolve_row_index,
      resolve_row_index_async: props.resolve_row_index_async,
      resolve_row_ids_range: props.resolve_row_ids_range,
      on_visible_range_change: props.on_visible_range_change,
    };
  }, [
    props.get_row_at_index,
    props.get_row_id_at_index,
    props.items,
    props.on_visible_range_change,
    props.resolve_row_index_async,
    props.resolve_row_ids_range,
    props.resolve_row_index,
    props.visible_row_count,
  ]);
  // 校对页表格语义和菜单入口的唯一列配置。
  const columns = useMemo<AppTableColumn<ProofreadingClientItem>[]>(() => {
    return [
      {
        kind: "drag",
        id: "drag",
        width: 64,
        align: "center",
        title: t("app.drag.handle"),
        head_class_name: "proofreading-page__table-drag-head",
        cell_class_name: "proofreading-page__table-drag-cell",
      },
      {
        kind: "data",
        id: "src",
        title: t("proofreading_page.fields.source"),
        sortable: {},
        head_class_name: "proofreading-page__table-source-head",
        cell_class_name: "proofreading-page__table-source-cell",
        render_cell: (payload) => {
          return (
            <ProofreadingTextCell
              label={t("proofreading_page.fields.source")}
              name={payload.row.name_src || null}
              text={payload.row.src}
            />
          );
        },
      },
      {
        kind: "data",
        id: "dst",
        title: t("proofreading_page.fields.translation"),
        sortable: {},
        head_class_name: "proofreading-page__table-translation-head",
        cell_class_name: "proofreading-page__table-translation-cell",
        render_cell: (payload) => {
          return (
            <ProofreadingTextCell
              label={t("proofreading_page.fields.translation")}
              name={payload.row.name_dst || null}
              text={payload.row.dst}
            />
          );
        },
      },
      {
        kind: "data",
        id: "status",
        title: t("proofreading_page.fields.status"),
        width: 108,
        align: "center",
        sortable: {},
        head_class_name: "proofreading-page__table-status-head",
        cell_class_name: "proofreading-page__table-status-cell",
        render_cell: (payload) => {
          const row = payload.row;
          return (
            <ProofreadingStatusCell
              status={row.status}
              warnings={row.warnings}
              retranslating={retranslating_row_id_set.has(row.row_id)}
            />
          );
        },
      },
    ];
  }, [retranslating_row_id_set, t]);

  return (
    <Card variant="table" className="proofreading-page__table-card">
      <CardContent className="proofreading-page__table-card-content">
        <AppTable
          rows={props.items}
          columns={columns}
          selection_mode="multiple"
          selected_row_ids={props.selected_row_ids}
          active_row_id={props.active_row_id}
          anchor_row_id={props.anchor_row_id}
          sort_state={props.sort_state}
          get_row_id={(item) => item.row_id}
          row_model={row_model}
          scroll_to_row={props.scroll_to_row ?? undefined}
          preserve_scroll_anchor={props.preserve_scroll_anchor}
          on_selection_change={props.on_selection_change}
          on_selection_error={props.on_selection_error}
          on_sort_change={props.on_sort_change}
          on_row_activate={props.on_open_edit}
          render_row_context_menu_items={(payload) => {
            const target_row_ids = payload.target_row_ids;

            return (
              <AppContextMenuGroup>
                <AppContextMenuItem
                  aria-keyshortcuts="Enter"
                  onClick={() => {
                    run_after_context_menu_close(() => {
                      props.on_open_edit(payload.row_id);
                    });
                  }}
                >
                  <PencilLine />
                  {t("app.action.edit")}
                  <AppContextMenuShortcut>Enter</AppContextMenuShortcut>
                </AppContextMenuItem>
                {!props.readonly && (
                  <>
                    <AppContextMenuItem
                      onClick={() => {
                        run_after_context_menu_close(() => {
                          props.on_request_retranslate_row_ids(target_row_ids, payload.row_id);
                        });
                      }}
                    >
                      <RefreshCcw />
                      {t("proofreading_page.action.retranslate")}
                    </AppContextMenuItem>
                    <AppContextMenuItem
                      onClick={() => {
                        run_after_context_menu_close(() => {
                          props.on_request_clear_translation_row_ids(
                            target_row_ids,
                            payload.row_id,
                          );
                        });
                      }}
                    >
                      <Eraser />
                      {t("proofreading_page.action.clear_translation")}
                    </AppContextMenuItem>
                    <AppContextMenuSub>
                      <AppContextMenuSubTrigger>
                        <ListChecks />
                        {t("proofreading_page.action.set_translation_status")}
                      </AppContextMenuSubTrigger>
                      <AppContextMenuSubContent>
                        {ITEM_MANUAL_STATUSES.map((status) => (
                          <AppContextMenuItem
                            key={status}
                            onClick={() => {
                              props.on_request_set_translation_status_row_ids(
                                target_row_ids,
                                status,
                                payload.row_id,
                              );
                            }}
                          >
                            {t(PROOFREADING_STATUS_LABEL_KEY_BY_CODE[status])}
                          </AppContextMenuItem>
                        ))}
                      </AppContextMenuSubContent>
                    </AppContextMenuSub>
                  </>
                )}
              </AppContextMenuGroup>
            );
          }}
          box_selection_enabled
        />
      </CardContent>
    </Card>
  );
}
