import React from "react";
import ReactDOM from "react-dom/client";
import { RendererErrorBoundary } from "@frontend/app/diagnostics/renderer-error-boundary";
import { install_renderer_global_error_handlers } from "@frontend/app/diagnostics/renderer-error-reporter";
import "@frontend/index.css";

install_renderer_global_error_handlers();

async function mount_window(): Promise<void> {
  const { default: App } = await (new URLSearchParams(window.location.search).get("window") ===
  "logs"
    ? import("@frontend/app/log-window")
    : import("@frontend/app"));

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <RendererErrorBoundary>
        <App />
      </RendererErrorBoundary>
    </React.StrictMode>,
  );
}

void mount_window();
