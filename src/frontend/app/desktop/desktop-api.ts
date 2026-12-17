import { JsonTool } from "../../../shared/utils/json-tool";
import { normalize_backend_api_base_url } from "@shared/backend-api";
import {
  type LogDetail,
  type LogEntry,
  type LogLevel,
  type LogPage,
  type LogPageRequest,
} from "@shared/log";
import {
  is_app_error_code,
  APP_ERROR_DEFINITIONS,
  read_error_message,
  type ApiEnvelope,
  type AppErrorCode,
  type RendererErrorReport,
} from "@shared/error";

export type { LogDetail, LogEntry, LogLevel };

export type DesktopLocalErrorCode =
  | "missing_backend_api_base_url"
  | "http_error"
  | "network_failed";

export type DesktopApiErrorCode = AppErrorCode | DesktopLocalErrorCode;

const DESKTOP_ERROR_MESSAGES: Record<DesktopLocalErrorCode, string> = {
  missing_backend_api_base_url: "The backend API address is unavailable.",
  http_error: "The server returned an invalid response.",
  network_failed: "The network request failed.",
};

/**
 * 携带 Backend API 错误码，保持渲染层错误分支可判定
 */
export class DesktopApiError extends Error {
  public readonly code: DesktopApiErrorCode;
  public readonly details: Record<string, unknown>;

  /**
   * 初始化 DesktopApiError 依赖，保留 renderer 可判定的错误元数据
   */
  constructor(args: {
    code: DesktopApiErrorCode;
    message?: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(
      args.message?.trim() ||
        read_error_message(
          args.cause,
          is_app_error_code(args.code)
            ? APP_ERROR_DEFINITIONS[args.code].message
            : DESKTOP_ERROR_MESSAGES[args.code],
        ),
      args.cause === undefined ? undefined : { cause: args.cause },
    );
    this.name = "DesktopApiError";
    this.code = args.code;
    this.details = args.details ?? {};
  }

  /**
   * 本地 renderer 错误使用同一类，避免页面判断 Error.message
   */
  public static local(
    code: DesktopLocalErrorCode,
    details: Record<string, unknown> = {},
  ): DesktopApiError {
    return new DesktopApiError({ code, details });
  }
}

/** 判断错误是否因工程文件或打开周期已不存在所致，此时无法继续向该工程写入。 */
export function is_project_missing_error(error: unknown): boolean {
  return (
    error instanceof DesktopApiError &&
    (error.code === "project.not_found" || error.code === "project.not_loaded")
  );
}

/**
 * 从 Backend 响应壳构造统一 DesktopApiError。
 */
function build_desktop_api_error<data_type>(
  path: string,
  payload: ApiEnvelope<data_type> | null,
): DesktopApiError {
  const error = payload?.ok === false ? payload.error : undefined;
  const code = is_app_error_code(error?.code) ? error.code : "http_error";
  return new DesktopApiError({
    code,
    message: error?.message ?? "The server returned an invalid response.",
    details: error?.details ?? { path },
  });
}

/** 响应不是合法 JSON 时交由统一错误映射处理。 */
async function read_api_envelope<data_type>(
  response: Response,
): Promise<ApiEnvelope<data_type> | null> {
  try {
    return (await response.json()) as ApiEnvelope<data_type>;
  } catch {
    return null;
  }
}

/**
 * 把 fetch 抛错归一为携带请求路径的本地网络错误。
 */
function create_network_error(path: string, cause: unknown): DesktopApiError {
  return new DesktopApiError({
    code: "network_failed",
    details: { path },
    cause,
  });
}

/** 只消费宿主注入的地址，缺失时报告本地接入错误。 */
function read_backend_api_base_url(): string {
  const base_url = normalize_backend_api_base_url(window.desktopApp.backendApi.baseUrl);

  if (base_url === "") {
    throw DesktopApiError.local("missing_backend_api_base_url");
  }

  return base_url;
}

/**
 * 拼接 Backend API 绝对地址，并允许调用方传入有无斜杠的路径。
 */
function build_api_url(base_url: string, path: string): string {
  const normalized_path = path.startsWith("/") ? path : `/${path}`;
  return `${base_url}${normalized_path}`;
}

/**
 * 通过统一 JSON envelope 提交 Backend POST 命令。
 */
export async function api_fetch<data_type>(
  path: string,
  body: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<data_type> {
  return api_request<data_type>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JsonTool.stringifyStrict(body),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** 文件字节直接交给浏览器传输，复用 JSON 回执和错误映射。 */
export async function api_upload<data_type>(
  path: string,
  file: Blob,
  signal: AbortSignal,
): Promise<data_type> {
  return api_request<data_type>(path, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * 通过同一错误映射读取 Backend GET query。
 */
export async function api_get<data_type>(path: string): Promise<data_type> {
  return api_request<data_type>(path, { method: "GET" });
}

/**
 * 收口 Backend 请求、网络异常与公开错误 envelope，调用方只接收 data。
 */
async function api_request<data_type>(path: string, init: RequestInit): Promise<data_type> {
  const response = await fetch_api_response(path, init);
  const payload = await read_api_envelope<data_type>(response);

  if (!response.ok || payload?.ok !== true || payload.data === undefined) {
    throw build_desktop_api_error(path, payload);
  }

  return payload.data;
}

/** 字节预览复用网络与错误边界，由组件管理 Blob URL 生命周期。 */
export async function api_blob(path: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch_api_response(path, { method: "GET", signal });
  if (!response.ok) throw build_desktop_api_error(path, await read_api_envelope(response));
  return response.blob();
}

/** 各类请求共用宿主地址和网络错误转换。 */
async function fetch_api_response(path: string, init: RequestInit): Promise<Response> {
  const base_url = read_backend_api_base_url();
  try {
    return await fetch(build_api_url(base_url, path), init);
  } catch (error) {
    throw create_network_error(path, error);
  }
}

/**
 * renderer 诊断只通过公开 Backend API 写日志，保持页面侧不直接接触 Node/Electron 日志能力。
 */
export async function report_renderer_error(report: RendererErrorReport): Promise<void> {
  await api_fetch<Record<string, never>>("/api/diagnostics/renderer-error", report);
}

/** 从同一后端地址建立页面事件流。 */
function open_event_source_at_path(path: string): EventSource {
  return new EventSource(build_api_url(read_backend_api_base_url(), path));
}

/** 运行期地址已由 main 在 Backend ready 后注入，renderer 直接建立共享事件流。 */
export function open_event_stream(): EventSource {
  return open_event_source_at_path("/api/events/stream");
}

// 日志流只接受轻量事件字段，缺失预览契约时直接丢弃该条边界数据
/** 读取当前日志文件日期并沿用调用方的取消信号。 */
export async function read_log_dates(signal?: AbortSignal): Promise<string[]> {
  const result = await api_fetch<{ dates: string[] }>("/api/logs/files", {}, signal);
  return result.dates;
}

export function read_log_page(request: LogPageRequest, signal?: AbortSignal): Promise<LogPage> {
  return api_fetch<LogPage>("/api/logs/page", { ...request }, signal);
}

export async function read_log_detail(
  id: string,
  revision: string,
  signal?: AbortSignal,
): Promise<LogDetail | null> {
  const result = await api_fetch<{ detail: LogDetail | null }>(
    "/api/logs/detail",
    { id, revision },
    signal,
  );
  return result.detail;
}

/** 外链不做应用级判断或改写，原样交给桌面宿主。 */
export async function open_external_url(url: string): Promise<void> {
  await window.desktopApp.openExternalUrl(url);
}
