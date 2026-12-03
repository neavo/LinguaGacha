import { is_json_record } from "../../domain/json";
import type { LogErrorContext, LogErrorContextInput } from "./log-error";
import {
  sanitize_log_error_context,
  summarize_log_error_path,
  summarize_log_error_url,
} from "./log-error";

const MAX_RENDERER_DIAGNOSTIC_TEXT_LENGTH = 4096;
// 快照和异常报告只记录定位所需字段。event 只供异常报告的 triggeringEvent 使用。
const RENDERER_DIAGNOSTIC_CONTEXT_KEYS = {
  project: ["loaded", "path", "projectPath", "projectRevision", "runRevision", "sessionStatus"],
  task: [
    "runRevision",
    "taskType",
    "status",
    "busy",
    "requestInFlightCount",
    "progress",
    "runProgress",
  ],
  event: [
    "topic",
    "eventId",
    "source",
    "projectPath",
    "projectRevision",
    "updatedSections",
    "sectionRevisions",
    "operationCount",
    "task",
    "keys",
    "operation",
    "change",
    "changeCount",
    "projectChanges",
    "phase",
    "taskSnapshot",
  ],
} as const;

type RendererDiagnosticsContextKey = keyof typeof RENDERER_DIAGNOSTIC_CONTEXT_KEYS;

// 异常补充上下文排除工程内容和完整事件载荷。
const RENDERER_ERROR_CONTEXT_KEYS = [
  "stage",
  "reason",
  "recovery",
  "operation",
  "phase",
  "taskType",
  "page",
  "mode",
  "signalSeq",
  "itemIdCount",
  "componentStack",
  "eventKind",
  "filename",
  "line",
  "column",
  "location",
] as const;

// renderer 实际异常补充上下文的唯一字段词表。
type RendererErrorContextKey = (typeof RENDERER_ERROR_CONTEXT_KEYS)[number];

// 只允许白名单字段，调用点不能传入自定义业务对象。
export type RendererErrorContextInput = Partial<Record<RendererErrorContextKey, unknown>>;

export type RendererDiagnosticsContext = {
  route?: string; // 定位当前 renderer 页面区域
  project?: LogErrorContext; // 只保存项目身份和 revision 级摘要
  task?: LogErrorContext; // 只保存任务状态和进度级摘要
};

/**
 * renderer 诊断快照只包含路由、工程和任务摘要。
 */
export function normalize_renderer_diagnostics_context(value: unknown): RendererDiagnosticsContext {
  if (!is_json_record(value)) {
    return {};
  }
  const route = normalize_renderer_diagnostics_text(value["route"]);
  const project = normalize_renderer_diagnostics_context_field(value["project"], "project");
  const task = normalize_renderer_diagnostics_context_field(value["task"], "task");
  return {
    ...(route === undefined ? {} : { route }),
    ...(project === undefined ? {} : { project }),
    ...(task === undefined ? {} : { task }),
  };
}

/**
 * 异常报告和诊断快照共用短文本裁剪规则。
 */
export function normalize_renderer_diagnostics_text(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  return trim_renderer_diagnostic_text(value);
}

/**
 * renderer 诊断上下文字段必须先过白名单和路径摘要，再交给 shared JSON 裁剪。
 */
export function normalize_renderer_diagnostics_context_field(
  value: unknown,
  key: RendererDiagnosticsContextKey,
): LogErrorContext | undefined {
  if (!is_json_record(value)) {
    return undefined;
  }
  const context = sanitize_log_error_context(pick_renderer_diagnostic_context(value, key));
  return Object.keys(context).length === 0 ? undefined : context;
}

/**
 * renderer error context 只接收白名单字段；敏感身份字段在这里转成摘要值对象。
 */
export function normalize_renderer_error_context(value: unknown): LogErrorContext | undefined {
  if (!is_json_record(value)) {
    return undefined;
  }
  const context = sanitize_log_error_context(pick_renderer_error_context(value));
  return Object.keys(context).length === 0 ? undefined : context;
}

/** 先按快照或事件的字段范围取值，再做通用日志裁剪。 */
function pick_renderer_diagnostic_context(
  record: Record<string, unknown>,
  key: keyof typeof RENDERER_DIAGNOSTIC_CONTEXT_KEYS,
): LogErrorContextInput {
  return Object.fromEntries(
    RENDERER_DIAGNOSTIC_CONTEXT_KEYS[key].flatMap((context_key) => {
      if (!(context_key in record)) {
        return [];
      }
      return [[context_key, summarize_renderer_diagnostic_context_value(context_key, record)]];
    }),
  );
}

/** 路径只保留可定位的摘要，其余已准入字段交给通用裁剪。 */
function summarize_renderer_diagnostic_context_value(
  context_key: string,
  record: Record<string, unknown>,
): unknown {
  const value = record[context_key];
  if ((context_key === "path" || context_key === "projectPath") && typeof value === "string") {
    return summarize_log_error_path(value);
  }
  return value;
}

/** 异常上下文只接收登记字段，避免附带业务载荷。 */
function pick_renderer_error_context(record: Record<string, unknown>): LogErrorContextInput {
  return Object.fromEntries(
    RENDERER_ERROR_CONTEXT_KEYS.flatMap((context_key) => {
      if (!(context_key in record)) {
        return [];
      }
      return [[context_key, summarize_renderer_error_context_value(context_key, record)]];
    }),
  );
}

/** 路径与 URL 使用各自的脱敏规则，非法值按空身份处理。 */
function summarize_renderer_error_context_value(
  context_key: RendererErrorContextKey,
  record: Record<string, unknown>,
): unknown {
  const value = record[context_key];
  if (context_key === "filename") {
    return typeof value === "string"
      ? summarize_log_error_path(value)
      : summarize_log_error_path("");
  }
  if (context_key === "location") {
    return typeof value === "string" ? summarize_log_error_url(value) : summarize_log_error_url("");
  }
  return value;
}

/** 统一换行并限制单段文本长度，控制诊断体积。 */
function trim_renderer_diagnostic_text(value: string): string {
  const text = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  return text.length > MAX_RENDERER_DIAGNOSTIC_TEXT_LENGTH
    ? `${text.slice(0, MAX_RENDERER_DIAGNOSTIC_TEXT_LENGTH)}...`
    : text;
}
