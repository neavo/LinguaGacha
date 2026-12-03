import { app, type BrowserWindow } from "electron";

import {
  normalize_renderer_diagnostics_context,
  summarize_log_error_path,
  summarize_log_error_url,
  type LogErrorContext,
  type RendererDiagnosticsContext,
} from "../../shared/error";

type RendererWindowKind = "main" | "log";

export type RendererProcessDiagnosticsRegistry = {
  registerWindow: (
    target_window: BrowserWindow,
    kind: RendererWindowKind,
  ) => RendererWindowDiagnostics;
  recordRendererDiagnostics: (sender: Electron.WebContents, context: unknown) => void;
};

type RendererWindowDiagnostics = {
  buildProcessGoneContext: (details: Electron.RenderProcessGoneDetails) => Record<string, unknown>;
  buildUnresponsiveContext: () => Record<string, unknown>;
};

type RendererWindowDiagnosticsState = {
  windowKind: RendererWindowKind; // 区分主窗口和日志窗口，避免崩溃归因混淆
  webContentsId: number; // IPC sender 与窗口状态对齐的稳定键
  createdAt: string; // 帮助判断崩溃发生在首屏、热重载还是长时间任务后
  lastUrl: string; // URL 不离开 main，写日志时再计算摘要。
  osProcessId: number | null; // 用于匹配 Electron app metrics 与 Crashpad 文件
  lastRendererDiagnostics: (RendererDiagnosticsContext & { capturedAt: string }) | null;
};

/**
 * 由 main 持有窗口身份和最近一次 renderer 诊断快照，进程退出后仍可读取。
 */
export function create_renderer_process_diagnostics_registry(): RendererProcessDiagnosticsRegistry {
  const windows_by_web_contents_id = new Map<number, RendererWindowDiagnosticsState>(); // webContents.id 是窗口诊断状态的唯一索引

  /**
   * 将故障日志绑定到已注册窗口。只有 IPC 快照按 sender 查找窗口。
   */
  function registerWindow(
    target_window: BrowserWindow,
    kind: RendererWindowKind,
  ): RendererWindowDiagnostics {
    const web_contents = target_window.webContents;
    const state: RendererWindowDiagnosticsState = {
      windowKind: kind,
      webContentsId: web_contents.id,
      createdAt: new Date().toISOString(),
      lastUrl: "",
      osProcessId: null,
      lastRendererDiagnostics: null,
    };
    windows_by_web_contents_id.set(state.webContentsId, state);
    // 主框架提交导航时 PID 已可用，早于页面脚本完成与快照 IPC。
    web_contents.on("did-navigate", () => refresh_window_identity(state, web_contents));
    target_window.once("closed", () => {
      windows_by_web_contents_id.delete(state.webContentsId);
    });

    return {
      /** 渲染进程退出时保留上一个可读 PID，供转储定位。 */
      buildProcessGoneContext: ({ reason, exitCode }) => {
        refresh_window_identity(state, web_contents);
        return { reason, exitCode, ...build_window_context(state) };
      },
      /** 失去响应的进程仍可能存活，只按当前 PID 采集指标。 */
      buildUnresponsiveContext: () => {
        const active_pid = refresh_window_identity(state, web_contents);
        return {
          ...build_window_context(state),
          processMetric: summarize_process_metric(active_pid),
        };
      },
    };
  }

  /**
   * 接收 preload 转发的快照，在 main 边界重新校验字段。
   */
  function recordRendererDiagnostics(sender: Electron.WebContents, context: unknown): void {
    const state = windows_by_web_contents_id.get(sender.id);
    if (state === undefined) {
      return;
    }

    const snapshot = normalize_renderer_diagnostics_context(context);
    if (Object.keys(snapshot).length > 0) {
      state.lastRendererDiagnostics = {
        ...snapshot,
        capturedAt: new Date().toISOString(),
      };
    }
  }

  return { registerWindow, recordRendererDiagnostics };
}

/**
 * 进程退出或窗口销毁读不到 PID / URL 时，保留最后一次有效值且不阻断恢复链路。
 */
function refresh_window_identity(
  state: RendererWindowDiagnosticsState,
  web_contents: Electron.WebContents,
): number | null {
  if (web_contents.isDestroyed()) return null;
  try {
    const url = web_contents.getURL();
    if (url !== "") state.lastUrl = url;
  } catch {
    // 渲染进程退出边界读取失败时保留上次有效 URL，避免诊断抛错触发主进程退出。
  }
  try {
    const pid = web_contents.getOSProcessId();
    if (pid <= 0) return null;
    state.osProcessId = pid;
    return pid;
  } catch {
    return null; // 同上，保留上次有效 PID 继续输出故障日志。
  }
}

/**
 * 拼装崩溃和卡死共用窗口上下文，保证两类主进程诊断字段一致。
 */
function build_window_context(state: RendererWindowDiagnosticsState): Record<string, unknown> {
  return {
    windowKind: state.windowKind,
    webContentsId: state.webContentsId,
    createdAt: state.createdAt,
    lastUrlIdentity: summarize_log_error_url(state.lastUrl),
    osProcessId: state.osProcessId,
    crashDumpDirectory: read_crash_dump_directory_identity(),
    rendererDiagnostics: state.lastRendererDiagnostics,
  };
}

/**
 * 日志只保留 Crashpad 目录摘要，目录不可用时仍可记录故障。
 */
function read_crash_dump_directory_identity(): LogErrorContext | null {
  try {
    return summarize_log_error_path(app.getPath("crashDumps"));
  } catch {
    return null;
  }
}

/**
 * 只抽取定位性能和内存问题所需的 app metric 字段，避免写入 Electron 内部对象。
 */
function summarize_process_metric(os_process_id: number | null): Record<string, unknown> | null {
  if (os_process_id === null) {
    return null;
  }

  let process_metric: Electron.ProcessMetric | undefined;
  try {
    process_metric = app.getAppMetrics().find((metric) => metric.pid === os_process_id);
  } catch {
    // 进程指标采集失败不应中断卡死日志写入或反向触发主进程致命异常。
    return null;
  }
  if (process_metric === undefined) {
    return null;
  }

  return {
    pid: process_metric.pid,
    type: process_metric.type,
    cpu: {
      percentCPUUsage: process_metric.cpu.percentCPUUsage,
      idleWakeupsPerSecond: process_metric.cpu.idleWakeupsPerSecond,
    },
    memory: {
      workingSetSize: process_metric.memory.workingSetSize,
      peakWorkingSetSize: process_metric.memory.peakWorkingSetSize,
      privateBytes: process_metric.memory.privateBytes,
    },
  };
}
