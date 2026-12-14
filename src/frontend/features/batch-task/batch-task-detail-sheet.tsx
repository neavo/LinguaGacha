import { useEffect, useEffectEvent, useRef, useState, type JSX } from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { batch_task_endpoint_key, type BatchTaskEndpoint } from "@domain/batch-task";
import type { BatchTaskMetrics } from "@shared/batch-task";
import { CircleStop, XIcon } from "lucide-react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Badge } from "@frontend/widgets/badge/badge";
import { Card } from "@frontend/widgets/card/card";
import { AppButton } from "@frontend/widgets/app-button";
import { MODEL_THINKING_LEVEL_LABEL_KEY } from "@frontend/features/model-selection/model-selection-meta";
import { build_batch_task_cards, type BatchTaskSummaryDisplay } from "./batch-task-display";
import { BatchTaskWaveform } from "./batch-task-waveform";
import "./batch-task.css";

type BatchTaskDetailSheetProps = {
  open: boolean;
  summary: Pick<BatchTaskSummaryDisplay, "status_text" | "tone">;
  metrics: BatchTaskMetrics;
  waveform_history: readonly number[];
  on_close: () => void;
  on_request_stop_confirmation: () => void;
};

/** 侧栏展示波形与统计指标，任务状态作为对话框无障碍名称。 */
export function BatchTaskDetailSheet(props: BatchTaskDetailSheetProps): JSX.Element {
  const { t } = useI18n();
  const close_ref = useRef<HTMLButtonElement>(null); // 打开后聚焦可见关闭动作。
  const { completion_percent, endpoints, kind, stopping } = props.metrics;
  const waveform_title = t("batch_translation.detail.waveform_title");
  return (
    <SheetPrimitive.Root
      data-slot="sheet"
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.on_close();
      }}
    >
      <SheetPrimitive.Portal data-slot="sheet-portal">
        <SheetPrimitive.Backdrop
          data-slot="sheet-overlay"
          className="[-webkit-app-region:no-drag] fixed inset-0 z-(--ui-layer-overlay) bg-black/10 opacity-100 transition-opacity duration-200 ease-in-out supports-backdrop-filter:backdrop-blur-xs data-starting-style:opacity-0 data-ending-style:opacity-0 motion-reduce:transition-none"
        />
        <SheetPrimitive.Popup
          data-slot="sheet-content"
          initialFocus={close_ref}
          aria-label={props.summary.status_text}
          className="batch-translation__sheet fixed inset-y-0 right-0 z-(--ui-layer-overlay) flex h-full flex-col border-l bg-clip-padding text-sm text-popover-foreground shadow-lg opacity-100 transition-[opacity,translate] duration-200 ease-in-out motion-reduce:transition-none data-starting-style:translate-x-[40px] data-starting-style:opacity-0 data-ending-style:translate-x-[40px] data-ending-style:opacity-0"
        >
          <div className="batch-translation__sheet-body">
            <Card variant="group" className="batch-translation__section">
              <div className="batch-translation__section-head">
                <h2 className="batch-translation__section-title">{waveform_title}</h2>
                {completion_percent === null ? null : (
                  <Badge tone={props.summary.tone}>{completion_percent.toFixed(2)}%</Badge>
                )}
              </div>
              <BatchTaskWaveform history={props.waveform_history} />
            </Card>

            <BatchTaskEndpoints
              active={props.open}
              label={t("batch_translation.detail.provider")}
              endpoints={endpoints}
            />
            <dl className="batch-translation__metrics-grid">
              {build_batch_task_cards(props.metrics, t).map(({ label, value, unit }) => (
                <Card
                  key={label}
                  variant="group"
                  render={<div />}
                  className="batch-translation__metric"
                >
                  <dt className="batch-translation__card-label">{label}</dt>
                  <dd className="batch-translation__metric-main">
                    <span className="batch-translation__metric-value">{value}</span>
                    {unit === "" ? null : (
                      <span className="batch-translation__metric-unit">{unit}</span>
                    )}
                  </dd>
                </Card>
              ))}
            </dl>
          </div>
          <div className="batch-translation__sheet-footer">
            <AppButton
              type="button"
              variant="destructive"
              disabled={kind === null || stopping}
              onClick={props.on_request_stop_confirmation}
            >
              <CircleStop data-icon="inline-start" />
              {t(stopping ? "batch_translation.summary.stopping" : "batch_translation.action.stop")}
            </AppButton>
          </div>
          <SheetPrimitive.Close
            data-slot="sheet-close"
            aria-label={t("app.action.close")}
            render={
              <AppButton
                ref={close_ref}
                variant="ghost"
                className="absolute top-3 right-3"
                size="icon-sm"
              />
            }
          >
            <XIcon aria-hidden="true" />
          </SheetPrimitive.Close>
        </SheetPrimitive.Popup>
      </SheetPrimitive.Portal>
    </SheetPrimitive.Root>
  );
}

const ENDPOINT_ROTATION_INTERVAL_MS = 4_000; // 多接入点并行时的自动轮换间隔（毫秒）

/** 保留当前接入点的位置，工程计数刷新时继续使用同一个轮换时钟。 */
function BatchTaskEndpoints({
  active,
  label,
  endpoints,
}: {
  active: boolean;
  label: string;
  endpoints: readonly BatchTaskEndpoint[];
}): JSX.Element {
  const { t } = useI18n();
  const entries = endpoints.map((endpoint) => ({
    key: batch_task_endpoint_key(endpoint),
    fields: [
      endpoint.provider_name.trim(),
      endpoint.model_id,
      t(
        endpoint.thinking_level === "CUSTOM"
          ? "batch_translation.detail.custom_thinking"
          : MODEL_THINKING_LEVEL_LABEL_KEY[endpoint.thinking_level],
      ),
    ] as const,
  }));
  const [rotation, set_rotation] = useState<{ current_key: string; previous_key: string } | null>(
    null,
  );
  const [hovered, set_hovered] = useState(false);
  const [focused, set_focused] = useState(false);
  const index = Math.max(
    0,
    entries.findIndex(({ key }) => key === rotation?.current_key),
  );
  const current = entries[index];
  const multiple = entries.length > 1;
  const previous =
    multiple && current?.key === rotation?.current_key
      ? entries.find(({ key }) => key === rotation?.previous_key)
      : undefined;
  const advance = useEffectEvent(() => {
    const next = entries[(index + 1) % entries.length];
    if (current === undefined || next === undefined || next === current) return; // 旧定时器可能尚未清理。
    set_rotation({ current_key: next.key, previous_key: current.key });
  });

  useEffect(() => {
    if (!active || !multiple || hovered || focused) return;
    const timer = window.setInterval(() => advance(), ENDPOINT_ROTATION_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [active, focused, hovered, multiple]);

  return (
    <Card
      variant="group"
      className="batch-translation__endpoints"
      onMouseEnter={() => set_hovered(true)}
      onMouseLeave={() => set_hovered(false)}
    >
      <span className="batch-translation__card-label">{label}</span>
      <div
        className="batch-translation__endpoint-slot"
        tabIndex={multiple ? 0 : undefined}
        onFocus={() => set_focused(true)}
        onBlur={() => set_focused(false)}
      >
        {previous === undefined ? null : (
          <span key={"previous:" + previous.key} data-leaving aria-hidden="true">
            <EndpointFields fields={previous.fields} />
          </span>
        )}
        <span
          key={current?.key}
          data-entering={previous === undefined ? undefined : ""}
          title={current?.fields.filter(Boolean).join(" · ")}
        >
          {current === undefined ? "—" : <EndpointFields fields={current.fields} />}
        </span>
      </div>
    </Card>
  );
}

/** 供应商名称和模型 ID 可以截断，思考等级始终可见；空供应商名省略首段。 */
function EndpointFields({
  fields: [provider_name, model_id, level],
}: {
  fields: readonly [string, string, string];
}): JSX.Element {
  return (
    <>
      {provider_name === "" ? null : (
        <>
          <span className="batch-translation__endpoint-field">{provider_name}</span>
          <span className="batch-translation__endpoint-separator">{" · "}</span>
        </>
      )}
      <span className="batch-translation__endpoint-field">{model_id}</span>
      <span className="batch-translation__endpoint-separator">{" · "}</span>
      <span>{level}</span>
    </>
  );
}
