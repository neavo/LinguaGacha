import type { JSX, ReactNode } from "react";
import { DragDropProvider } from "@dnd-kit/react";
import { useSortable } from "@dnd-kit/react/sortable";
import {
  Brain,
  ChevronDown,
  Gauge,
  GripVertical,
  ListChecks,
  PencilLine,
  Plus,
  Send,
  Settings2,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";

import {
  LLM_SELECTION_TARGETS,
  MODEL_SPEED_LEVELS,
  supports_model_speed_level,
  type LlmSelectionTarget,
  type ModelProtocol,
  type ModelSelection,
  type ModelSpeedLevel,
} from "@domain/model";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import { LevelOptions } from "@frontend/features/model-selection/level-options";
import { MODEL_THINKING_LEVEL_LABEL_KEY } from "@frontend/features/model-selection/model-selection-meta";
import { Card } from "@frontend/shadcn/card";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppDropdownMenuRadioGroup,
  AppDropdownMenuRadioItem,
  AppDropdownMenuSeparator,
  AppDropdownMenuSub,
  AppDropdownMenuSubContent,
  AppDropdownMenuSubTrigger,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import {
  SORTABLE_OPTIONS,
  SORTABLE_PROVIDER_OPTIONS,
} from "@frontend/widgets/interactions/sortable";
import { useReorder } from "@frontend/widgets/interactions/use-reorder";
import type { ProviderModelEntrySnapshot, ProviderModelPatch } from "@shared/model-page";
import { MODEL_SPEED_LEVEL_LABEL_KEY } from "../types";

/** 行内编辑菜单可打开的单模型子弹窗分区。 */
export type ProviderModelEditSection = "model_id" | "concurrency" | "advanced";

type ProviderModelsSectionProps = {
  protocol: ModelProtocol;
  models: readonly ProviderModelEntrySnapshot[];
  model_selection: ModelSelection;
  readonly: boolean;
  test_disabled: boolean;
  onOpenInput: () => void;
  onOpenFetch: () => void;
  onReorderModels: (ordered_ids: string[]) => Promise<void>;
  onPatchModel: (id: string, patch: ProviderModelPatch) => Promise<boolean>;
  onTestModel: (id: string) => void;
  onEditModel: (section: ProviderModelEditSection, id: string) => void;
  onDeleteModel: (id: string) => void;
};

type SortableProviderModelRowProps = {
  entry: ProviderModelEntrySnapshot;
  protocol: ModelProtocol;
  usages: readonly LlmSelectionTarget[];
  index: number;
  drag_disabled: boolean;
  readonly: boolean;
  test_disabled: boolean;
  onPatch: (patch: ProviderModelPatch) => Promise<boolean>;
  onTest: () => void;
  onEdit: (section: ProviderModelEditSection) => void;
  onDelete: () => void;
};

/** 思考等级与速度等级共用的单选子菜单，触发器悬停时在左侧展示说明以避免遮挡子菜单。 */
function LevelSubMenu<T extends string>(props: {
  icon: ReactNode;
  title: string;
  description: string;
  value: T;
  levels: readonly T[];
  label_keys: Readonly<Record<T, LocaleKey>>;
  default_hint: string;
  readonly: boolean;
  onSelect: (level: T) => void;
}): JSX.Element {
  const { t } = useI18n();
  return (
    <AppDropdownMenuSub>
      <Tooltip>
        <TooltipTrigger
          render={
            <AppDropdownMenuSubTrigger>
              {props.icon}
              {props.title}
            </AppDropdownMenuSubTrigger>
          }
        />
        <TooltipContent side="left">{props.description}</TooltipContent>
      </Tooltip>
      <AppDropdownMenuSubContent>
        <AppDropdownMenuRadioGroup value={props.value}>
          <LevelOptions
            levels={props.levels}
            separator={<AppDropdownMenuSeparator />}
            default_hint={props.default_hint}
            item={(level) => (
              <AppDropdownMenuRadioItem
                value={level}
                disabled={props.readonly}
                onClick={() => {
                  // 点击已选档位时免发补丁请求。
                  if (level !== props.value) props.onSelect(level);
                }}
              >
                {t(props.label_keys[level])}
              </AppDropdownMenuRadioItem>
            )}
          />
        </AppDropdownMenuRadioGroup>
      </AppDropdownMenuSubContent>
    </AppDropdownMenuSub>
  );
}

/** 单个可排序模型行：左侧保留对齐的拖拽手柄，信息条尾部按用途色标注显式绑定的槽位，行尾为编辑下拉菜单。 */
function SortableProviderModelRow(props: SortableProviderModelRowProps): JSX.Element {
  const { t } = useI18n();
  const { entry } = props;
  const { ref, handleRef, isDragSource } = useSortable({
    ...SORTABLE_OPTIONS,
    id: entry.id,
    index: props.index,
    disabled: props.drag_disabled,
  });

  const drag_label = t(props.drag_disabled ? "app.drag.disabled" : "app.drag.enabled");
  const thinking_text = t(MODEL_THINKING_LEVEL_LABEL_KEY[entry.thinking.level]);
  // 不支持速度等级的协议保留菜单入口且不禁用，但展示与可选项均收敛为 DEFAULT。
  const speed_supported = supports_model_speed_level(props.protocol);
  const concurrency_managed = props.protocol === "antigravity-acp"; // ACP 并发与 RPM 由应用自动托管，不提供手动编辑入口
  const speed_levels: readonly ModelSpeedLevel[] = speed_supported
    ? MODEL_SPEED_LEVELS
    : ["DEFAULT"];
  const effective_speed: ModelSpeedLevel = speed_supported ? entry.request.speed_level : "DEFAULT";
  const speed_text = t(MODEL_SPEED_LEVEL_LABEL_KEY[effective_speed]);
  /** 限流值为 0 表示自动调度，其余展示具体数值。 */
  const format_limit = (value: number): string =>
    value === 0 ? t("model_page.fields.models.auto") : String(value);
  const concurrency_text = format_limit(entry.threshold.concurrency_limit);
  const rpm_text = format_limit(entry.threshold.rpm_limit);
  const summary_text = `${thinking_text} · ${speed_text} · ${concurrency_text} · ${rpm_text}`;

  return (
    <li
      ref={ref}
      className="model-page__provider-model-row"
      data-dragging={isDragSource ? "true" : undefined}
    >
      <Tooltip disabled={isDragSource}>
        <TooltipTrigger
          render={
            <TooltipTarget className="model-page__provider-model-handle-slot">
              <AppButton
                ref={handleRef}
                type="button"
                variant="ghost"
                size="icon-sm"
                className="model-page__provider-model-handle"
                disabled={props.drag_disabled}
                aria-label={drag_label}
              >
                <GripVertical aria-hidden="true" />
              </AppButton>
            </TooltipTarget>
          }
        />
        <TooltipContent>{drag_label}</TooltipContent>
      </Tooltip>

      <div className="model-page__provider-model-copy">
        <span className="model-page__provider-model-id">{entry.model_id}</span>
        <div className="model-page__provider-model-meta">
          <Tooltip>
            <TooltipTrigger
              render={
                <span tabIndex={0} className="model-page__provider-model-summary">
                  {summary_text}
                </span>
              }
            />
            <TooltipContent side="bottom">
              <div className="grid grid-cols-[auto_auto] gap-x-8 gap-y-0.5 tabular-nums">
                <span>{t("model_page.fields.thinking.title")}</span>
                <span className="text-right">{thinking_text}</span>
                <span>{t("model_page.fields.speed.title")}</span>
                <span className="text-right">{speed_text}</span>
                <span>{t("model_page.fields.concurrency_limit.title")}</span>
                <span className="text-right">{concurrency_text}</span>
                <span>{t("model_page.fields.rpm_limit.title")}</span>
                <span className="text-right">{rpm_text}</span>
              </div>
            </TooltipContent>
          </Tooltip>

          {props.usages.map((usage) => (
            <span key={usage} className="model-page__provider-model-usage-item">
              <span aria-hidden="true">·</span>
              <span className="model-page__provider-model-usage" data-usage={usage}>
                {t(`app.model.usage.${usage}`)}
              </span>
            </span>
          ))}
        </div>
      </div>

      <AppDropdownMenu>
        <AppDropdownMenuTrigger
          render={
            <AppButton type="button" variant="outline" size="sm">
              <SlidersHorizontal data-icon="inline-start" />
              {t("model_page.action.edit")}
              <ChevronDown data-icon="inline-end" />
            </AppButton>
          }
        />
        <AppDropdownMenuContent align="end" className="model-page__provider-model-menu">
          <Tooltip>
            <TooltipTrigger
              render={
                <AppDropdownMenuItem onClick={() => props.onEdit("model_id")}>
                  <PencilLine aria-hidden="true" />
                  {t("model_page.fields.model_id.title")}
                </AppDropdownMenuItem>
              }
            />
            <TooltipContent side="left">
              {t("model_page.fields.model_id.description")}
            </TooltipContent>
          </Tooltip>

          <LevelSubMenu
            icon={<Brain aria-hidden="true" />}
            title={t("model_page.fields.thinking.title")}
            description={t("model_page.fields.thinking.description")}
            value={entry.thinking.level}
            levels={entry.available_thinking_levels}
            label_keys={MODEL_THINKING_LEVEL_LABEL_KEY}
            default_hint={t("app.model.thinking_level.default_description")}
            readonly={props.readonly}
            onSelect={(level) => void props.onPatch({ thinking: { level } })}
          />

          <LevelSubMenu
            icon={<Gauge aria-hidden="true" />}
            title={t("model_page.fields.speed.title")}
            description={t("model_page.fields.speed.description")}
            value={effective_speed}
            levels={speed_levels}
            label_keys={MODEL_SPEED_LEVEL_LABEL_KEY}
            default_hint={t("model_page.fields.speed.default_description")}
            readonly={props.readonly}
            onSelect={(level) => void props.onPatch({ request: { speed_level: level } })}
          />

          {!concurrency_managed ? (
            <AppDropdownMenuItem onClick={() => props.onEdit("concurrency")}>
              <SlidersHorizontal aria-hidden="true" />
              {t("model_page.action.concurrency_limit")}
            </AppDropdownMenuItem>
          ) : null}

          <AppDropdownMenuItem onClick={() => props.onEdit("advanced")}>
            <Settings2 aria-hidden="true" />
            {t("model_page.action.advanced_settings")}
          </AppDropdownMenuItem>

          <AppDropdownMenuSeparator />

          <AppDropdownMenuItem disabled={props.test_disabled} onClick={props.onTest}>
            <Send aria-hidden="true" />
            {t("model_page.action.test_model")}
          </AppDropdownMenuItem>

          <AppDropdownMenuSeparator />

          <AppDropdownMenuItem
            variant="destructive"
            disabled={props.readonly}
            onClick={props.onDelete}
          >
            <Trash2 aria-hidden="true" />
            {t("model_page.action.delete_model")}
          </AppDropdownMenuItem>
        </AppDropdownMenuContent>
      </AppDropdownMenu>
    </li>
  );
}

/** 轻量外置标题头与纯列表卡片组合，独立持有供应商内部模型拖拽排序会话。 */
export function ProviderModelsSection(props: ProviderModelsSectionProps): JSX.Element {
  const { t } = useI18n();
  const ids = props.models.map((item) => item.id);
  const by_id = new Map(props.models.map((item) => [item.id, item]));
  // 仅剩 1 个模型时禁用拖拽但保留手柄占位，维持列表左缘对齐。
  const reorder_disabled = props.readonly || props.models.length <= 1;
  const reorder = useReorder({
    ids,
    disabled: reorder_disabled,
    on_reorder: props.onReorderModels,
  });
  const drag_disabled = reorder_disabled || reorder.pending;

  return (
    <section
      className="model-page__provider-models-section"
      aria-label={t("model_page.fields.models.title")}
    >
      <div className="model-page__provider-models-head">
        <h3 className="model-page__provider-models-title">{t("model_page.fields.models.title")}</h3>
        <AppDropdownMenu>
          <AppDropdownMenuTrigger
            render={
              <AppButton
                type="button"
                variant="ghost"
                size="xs"
                className="model-page__provider-models-action"
                disabled={props.readonly}
              >
                <Plus data-icon="inline-start" />
                {t("app.action.add")}
                <ChevronDown data-icon="inline-end" />
              </AppButton>
            }
          />
          <AppDropdownMenuContent align="end" className="model-page__provider-model-menu">
            <AppDropdownMenuItem disabled={props.readonly} onClick={props.onOpenInput}>
              <PencilLine aria-hidden="true" />
              {t("model_page.action.add_manual")}
            </AppDropdownMenuItem>
            <AppDropdownMenuItem disabled={props.readonly} onClick={props.onOpenFetch}>
              <ListChecks aria-hidden="true" />
              {t("model_page.action.add_from_list")}
            </AppDropdownMenuItem>
          </AppDropdownMenuContent>
        </AppDropdownMenu>
      </div>

      <DragDropProvider {...SORTABLE_PROVIDER_OPTIONS} {...reorder.events}>
        <Card variant="group" render={<ul />} className="model-page__provider-models-list">
          {reorder.ordered_ids.map((id, index) => {
            const entry = by_id.get(id)!;
            const usages = LLM_SELECTION_TARGETS.filter(
              (usage) => props.model_selection[usage] === entry.id,
            );
            return (
              <SortableProviderModelRow
                key={entry.id}
                entry={entry}
                protocol={props.protocol}
                usages={usages}
                index={index}
                drag_disabled={drag_disabled}
                readonly={props.readonly}
                test_disabled={props.test_disabled}
                onPatch={(patch) => props.onPatchModel(entry.id, patch)}
                onTest={() => props.onTestModel(entry.id)}
                onEdit={(section) => props.onEditModel(section, entry.id)}
                onDelete={() => props.onDeleteModel(entry.id)}
              />
            );
          })}
        </Card>
      </DragDropProvider>
    </section>
  );
}
