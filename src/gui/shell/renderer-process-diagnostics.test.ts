import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const get_app_metrics = vi.hoisted(() =>
  vi.fn(() => [
    {
      pid: 4242,
      type: "Tab",
      cpu: { percentCPUUsage: 12.5, idleWakeupsPerSecond: 1 },
      memory: { workingSetSize: 2048, peakWorkingSetSize: 4096, privateBytes: 1024 },
    },
  ]),
);

vi.mock("electron", () => ({
  app: {
    getAppMetrics: get_app_metrics,
    getPath: () => "C:/Users/test/AppData/Roaming/LinguaGacha/Crashpad",
  },
}));

/** 模拟导航提交时的进程身份、退出空值与销毁态。 */
class FakeWebContents extends EventEmitter {
  readonly id = 7;
  pid = 0;
  url = "";
  destroyed = false;

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getOSProcessId(): number {
    if (this.destroyed) throw new Error("Object has been destroyed");
    return this.pid;
  }

  getURL(): string {
    if (this.destroyed) throw new Error("Object has been destroyed");
    return this.url;
  }

  /** Electron 在页面完成加载前就提交导航。 */
  commit_navigation(pid: number, url: string): void {
    this.pid = pid;
    this.url = url;
    this.emit("did-navigate");
  }

  /** 进程退出后 PID 无效，也可能读不到页面 URL。 */
  exit(): void {
    this.pid = 0;
    this.url = "";
  }
}

describe("renderer process diagnostics", () => {
  it("保留崩溃前的窗口身份与快照，且只采集存活进程的指标", async () => {
    const { create_renderer_process_diagnostics_registry } =
      await import("./renderer-process-diagnostics");
    const registry = create_renderer_process_diagnostics_registry();
    const web_contents = new FakeWebContents();
    const target_window = Object.assign(new EventEmitter(), { webContents: web_contents });
    const diagnostics = registry.registerWindow(target_window as never, "main");

    web_contents.commit_navigation(4242, "app://linguagacha/workbench");
    registry.recordRendererDiagnostics(web_contents as never, { route: "workbench" });
    expect(diagnostics.buildUnresponsiveContext()).toMatchObject({
      processMetric: { pid: 4242, memory: { workingSetSize: 2048 } },
    });

    get_app_metrics.mockClear().mockReturnValue([]);
    web_contents.exit();
    const details: Electron.RenderProcessGoneDetails = { reason: "crashed", exitCode: -36861 };
    const context = diagnostics.buildProcessGoneContext(details);
    expect(context).toMatchObject({
      ...details,
      osProcessId: 4242,
      lastUrlIdentity: { pathBasename: "workbench" },
      crashDumpDirectory: { basename: "Crashpad" },
      rendererDiagnostics: { route: "workbench" },
    });
    expect(context).not.toHaveProperty("processMetric");
    expect(get_app_metrics).not.toHaveBeenCalled();

    web_contents.commit_navigation(4321, "app://linguagacha/recovery");
    web_contents.exit();
    expect(diagnostics.buildProcessGoneContext(details)).toMatchObject({
      osProcessId: 4321,
      lastUrlIdentity: { pathBasename: "recovery" },
    });

    web_contents.destroyed = true;
    expect(diagnostics.buildUnresponsiveContext()).toMatchObject({
      osProcessId: 4321,
      processMetric: null,
    });
  });
});
