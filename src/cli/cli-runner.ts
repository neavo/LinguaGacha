import os from "node:os";
import path from "node:path";
import { app, session } from "electron";
import { AgentRuntimeHost } from "../backend/bootstrap/agent-runtime-host";
import { BackendResources, collect_failure } from "../backend/bootstrap/backend-resources";
import type { BackendWorkerExecution } from "../backend/worker/worker-execution";
import { resolve_system_app_language } from "../domain/app-language";
import { create_agent_image_host } from "../native/agent-image-host";
import { configure_app_proxy } from "../native/app-proxy";
import { resolve_app_resources } from "../native/app-resources";
import { create_image_text_host } from "../native/image-text-host";
import { default_native_fs as fs } from "../native/native-fs";
import { create_pdf_host } from "../native/pdf-host";
import { CLIJob } from "./cli-job-runner";
import { write_stdout } from "./cli-output";
import type { CLICommandOptions } from "./cli-parser";
import { CLIJsonStatusReporter } from "./cli-status-reporter";

/** 每个进程只受理一次无人值守任务，任务终态和退出码共用收尾后的结果。 */
export async function run_cli_command(
  app_root: string,
  options: CLICommandOptions,
  worker_execution: BackendWorkerExecution,
): Promise<0 | 1> {
  const job = new CLIJob(options);
  await app.whenReady();
  if (process.platform === "darwin") app.dock?.hide();
  await configure_app_proxy();

  const appResources = resolve_app_resources({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: app_root,
  });
  const reporter = new CLIJsonStatusReporter(write_stdout, options);
  const controller = new AbortController();
  // 信号只请求取消，工程提交和资源释放仍由任务负责。
  const interrupt = (signal: NodeJS.Signals) =>
    controller.abort(new Error(`CLI interrupted by ${signal}.`));
  // 隐藏窗口可能在脚本重试或清理时全部关闭，进程由任务终态决定何时退出。
  const keep_running = () => undefined;
  app.on("window-all-closed", keep_running);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const failures: unknown[] = []; // 保留首个故障，清理错误按发生顺序附加。
  let host: AgentRuntimeHost | undefined;
  let resources: BackendResources | undefined;
  let root: string | undefined;
  // 窗口按需创建，纯文本任务不会创建原生窗口。
  const pdfHost = create_pdf_host(appResources);
  const imageTextHost = create_image_text_host(appResources);
  const imageHost = create_agent_image_host();
  try {
    resources = await BackendResources.start({
      appRoot: app_root,
      defaultAppLanguage: resolve_system_app_language(app.getPreferredSystemLanguages()),
      builtinRoot: appResources.builtinRoot,
      readOnlySettings: { configPath: options.configPath },
      logTargets: { console: false, window: false },
      proxyResolver: { resolveProxy: (url) => session.defaultSession.resolveProxy(url) },
    });
    root = await fs.make_temp_dir(path.join(os.tmpdir(), "lg-"));
    host = await AgentRuntimeHost.start({
      resources,
      appResources,
      workerExecution: worker_execution,
      pdfHost,
      imageTextHost,
      imageHost,
      openDirectory: async () => undefined,
      pickSavePath: async () => null,
      publishEvent: () => undefined,
      publishAgent: (_topic, event) => reporter.emit_agent_event(event),
      unattended: {
        workspaceRootDir: path.join(root, "workspace"),
        onOutputPaths: job.record_output_paths,
      },
    });
    reporter.emit_started();
    await job.run(host.services, root, reporter, controller.signal);
  } catch (error) {
    failures.push(error);
  } finally {
    // 直到工程和所有文件句柄释放完毕才允许进程退出，重复信号不打断清理。
    await host?.dispose(failures);
    await collect_failure(failures, imageHost.dispose);
    await collect_failure(failures, imageTextHost.dispose);
    await collect_failure(failures, pdfHost.dispose);
    await collect_failure(failures, () => resources?.dispose());
    if (root !== undefined) {
      const directory = root;
      await collect_failure(failures, () =>
        fs.remove_async(directory, { recursive: true, force: true }),
      );
    }
    app.off("window-all-closed", keep_running);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  if (!host) {
    if (failures.length === 1) throw failures[0];
    throw new AggregateError(failures, "CLI startup and cleanup failed.", { cause: failures[0] });
  }
  if (controller.signal.aborted && failures.length === 0) failures.push(controller.signal.reason);
  reporter.emit_finished(job.result, failures);
  return failures.length === 0 ? 0 : 1;
}
