import { report_renderer_error } from "@frontend/app/desktop/desktop-api";
import {
  create_renderer_error_report,
  type LogErrorContextInput,
  type RendererDiagnosticsContext,
  type RendererErrorContextInput,
  type RendererErrorReport,
} from "@shared/error";

export type RendererErrorSource =
  | "global"
  | "render"
  | "sse"
  | "project-write"
  | "settings"
  | "scheduler"
  | "state-recovery"
  | "page-cache"
  | "worker";

export type RendererErrorCaptureOptions = {
  source: RendererErrorSource; // renderer 内部错误来源
  triggeringEvent?: LogErrorContextInput; // 记录导致异常的事件头
  context?: RendererErrorContextInput; // 只允许 renderer error 白名单字段
  dedupeKey?: string; // 用于调用点覆盖默认去重签名
};

// 同一错误在一秒窗口内只上报一次，避免渲染循环放大日志故障。
const RECENT_ERROR_TTL_MS = 1000;
// 去重记录只保留最近 16 项，诊断路径不能形成无界 renderer 状态。
const RECENT_ERROR_LIMIT = 16;

let diagnostics_context: RendererDiagnosticsContext = {};
const recent_error_signatures: Array<{ signature: string; capturedAt: number }> = [];

/**
 * 暂存当前快照。main 接收原生故障的快照，JS 异常上报时再归一其上下文。
 */
export function update_renderer_diagnostics_context(context: RendererDiagnosticsContext): void {
  diagnostics_context = context;
  try {
    window.desktopApp?.reportRendererDiagnostics(context);
  } catch {
    // 窗口卸载期间桥接可能已断开，仍可使用当前快照上报 JS 异常。
  }
}

/**
 * 捕获 renderer 实际异常并异步写入 Backend 日志；诊断失败不能反向影响页面运行。
 */
export function capture_renderer_error(error: unknown, options: RendererErrorCaptureOptions): void {
  const report = create_renderer_error_report({
    error,
    diagnosticsContext: diagnostics_context,
    ...options,
  });
  const signature = options.dedupeKey ?? build_error_signature(report);
  if (is_recent_error_signature(signature)) {
    return;
  }

  // 诊断写入失败不能再次进入诊断链路，否则网络/日志故障会放大成递归异常。
  void report_renderer_error(report).catch(() => undefined);
}

/**
 * 根入口注册浏览器级异常监听，覆盖 React 边界之外的未处理 promise 和事件回调错误。
 */
export function install_renderer_global_error_handlers(): () => void {
  /** 浏览器事件保留脚本位置，进入与 React 异常相同的上报入口。 */
  function handle_error(event: ErrorEvent): void {
    capture_renderer_error(event.error ?? event.message, {
      source: "global",
      context: {
        eventKind: "error",
        filename: event.filename,
        line: event.lineno,
        column: event.colno,
        location: window.location.href,
      },
    });
  }

  /** 未处理的 Promise 拒绝沿用全局异常来源与当前页面位置。 */
  function handle_unhandled_rejection(event: PromiseRejectionEvent): void {
    capture_renderer_error(event.reason, {
      source: "global",
      context: {
        eventKind: "unhandledrejection",
        location: window.location.href,
      },
    });
  }

  window.addEventListener("error", handle_error);
  window.addEventListener("unhandledrejection", handle_unhandled_rejection);
  return () => {
    window.removeEventListener("error", handle_error);
    window.removeEventListener("unhandledrejection", handle_unhandled_rejection);
  };
}

/** 用来源、消息、栈首部和路由识别短时间内重复上报的同一错误。 */
function build_error_signature(report: RendererErrorReport): string {
  const stack_head = report.error.stack?.split("\n").slice(0, 3).join("\n") ?? "";
  return [report.source, report.error.message, stack_head, report.route ?? ""].join("|");
}

/** 按时间和容量清理去重记录，避免连续异常长期占用内存。 */
function is_recent_error_signature(signature: string): boolean {
  const now = Date.now();
  while (
    recent_error_signatures.length > 0 &&
    now - (recent_error_signatures[0]?.capturedAt ?? now) > RECENT_ERROR_TTL_MS
  ) {
    recent_error_signatures.shift();
  }
  if (recent_error_signatures.some((entry) => entry.signature === signature)) {
    return true;
  }

  recent_error_signatures.push({ signature, capturedAt: now });
  while (recent_error_signatures.length > RECENT_ERROR_LIMIT) {
    recent_error_signatures.shift();
  }
  return false;
}
