import React from "react";
import ReactDOM from "react-dom/client";
import { RendererErrorBoundary } from "@frontend/app/diagnostics/renderer-error-boundary";
import { install_renderer_global_error_handlers } from "@frontend/app/diagnostics/renderer-error-reporter";
import "@frontend/index.css";

/** 主窗口与日志窗口共用渲染错误处理。 */
export function mount_window(content: React.ReactNode): void {
  install_renderer_global_error_handlers();
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <RendererErrorBoundary>{content}</RendererErrorBoundary>
    </React.StrictMode>,
  );
}
