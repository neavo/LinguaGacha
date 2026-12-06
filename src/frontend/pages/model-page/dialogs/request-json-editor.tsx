import { is_json_record, type JsonRecord } from "@domain/json";
import { Card, CardContent, CardDescription, CardTitle } from "@frontend/widgets/card/card";
import { AppEditor } from "@frontend/widgets/app-editor/app-editor";
import { BooleanSegmentedToggle } from "@frontend/widgets/boolean-segmented-toggle";
import { type JSX, useMemo, useState } from "react";

/** 把用户输入收窄为 JSON 对象，空文本等价于空配置。 */
function parse_request_json_text(value: string): JsonRecord | null {
  if (!value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return is_json_record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 格式化已保存的扩展 JSON；空对象转为空串以展示输入占位符。 */
function format_request_json_text(value: JsonRecord): string {
  return Object.keys(value).length ? JSON.stringify(value, null, 2) : "";
}

/** 保留非法 JSON 草稿，保存结束或外部快照变化后采用权威值。 */
function RequestJsonEditor(props: {
  value: JsonRecord;
  readonly: boolean;
  title: string;
  placeholder: string;
  onCommit: (value: JsonRecord) => Promise<boolean>;
  invalid_message: string;
}): JSX.Element {
  const baseline = useMemo(() => format_request_json_text(props.value), [props.value]); // 权威格式化基线
  const [draft, set_draft] = useState<{
    baseline: string;
    text: string;
    invalid: boolean;
    saving: boolean;
  } | null>(null); // 本地编辑草稿，null 表示直接展示基线
  if (draft && (draft.baseline !== baseline || props.readonly)) set_draft(null); // 外部快照更新或切回只读后丢弃草稿

  /** 失焦时校验并格式化提交，等价基线免发请求，非法 JSON 保留草稿并报错。 */
  async function commit(): Promise<void> {
    if (!draft || draft.saving || props.readonly) return;
    const value = parse_request_json_text(draft.text);
    if (value === null) {
      set_draft({ ...draft, invalid: true });
      return;
    }
    const formatted = format_request_json_text(value);
    if (formatted === baseline) {
      set_draft(null);
      return;
    }
    const pending = { baseline, text: formatted, invalid: false, saving: true };
    set_draft(pending);
    await props.onCommit(value);
    set_draft((current) => (current === pending ? null : current)); // 仅清除本次提交草稿，保留新输入
  }

  const locked = props.readonly || draft?.saving === true; // 只读或保存中禁止再次编辑与提交
  return (
    <AppEditor
      class_name="model-page__request-editor-control"
      syntax="json"
      value={draft?.text ?? baseline}
      placeholder={props.placeholder}
      aria_label={props.title}
      read_only={locked}
      error_message={!locked && draft?.invalid ? props.invalid_message : null}
      on_change={(text) => set_draft({ baseline, text, invalid: false, saving: false })}
      on_blur={locked ? undefined : () => void commit()}
    />
  );
}

/** 单模型自定义请求头与请求体共用卡片：输入框常驻显示，开关关闭时切换为只读禁用态。 */
export function RequestJsonCard(props: {
  title: string;
  description: string;
  placeholder: string;
  invalid_message: string;
  enabled: boolean;
  value: JsonRecord;
  readonly: boolean;
  onToggle: (enabled: boolean) => void;
  onCommit: (value: JsonRecord) => Promise<boolean>;
}): JSX.Element {
  return (
    <Card variant="group">
      <CardContent className="model-page__advanced-card-content">
        <div className="model-page__advanced-card-head">
          <div className="model-page__advanced-card-copy">
            <CardTitle>{props.title}</CardTitle>
            <CardDescription>{props.description}</CardDescription>
          </div>
          <div className="model-page__advanced-inline-control">
            <BooleanSegmentedToggle
              aria_label={props.title}
              value={props.enabled}
              className="model-page__advanced-toggle-group"
              stretch
              disabled={props.readonly}
              on_value_change={props.onToggle}
            />
          </div>
        </div>
        <RequestJsonEditor
          value={props.value}
          title={props.title}
          placeholder={props.placeholder}
          readonly={props.readonly || !props.enabled}
          invalid_message={props.invalid_message}
          onCommit={props.onCommit}
        />
      </CardContent>
    </Card>
  );
}
