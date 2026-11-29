import child_process from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { Dirent } from "node:fs";

import { download_with_aria2 } from "../../native/aria2-download";
import { apply_local_proxy_env, LocalProxyServer } from "../../native/local-proxy";
import {
  RELEASE_MANIFEST_URLS,
  build_windows_release_zip_name,
  is_newer_release,
  normalize_windows_release_arch,
  parse_release_snapshot,
  type DesktopUpdateInfo,
  type ParsedReleaseSnapshot,
  type WindowsReleaseArch,
  type WindowsReleaseDownloadAsset,
} from "../../shared/update/release-update";
import type {
  DesktopUpdateDownloadIpcRequest,
  DesktopUpdateDownloadProgress,
  DesktopUpdateDownloadResult,
  DesktopUpdateFallbackReason,
  DesktopUpdateLaunchRequest,
} from "../bridge/bridge-types";
import { parse_app_version } from "../../shared/app-version";
import { random_id } from "../../shared/utils/identifier";

const BERSERKER_EXECUTABLE_NAME = "berserker.exe";
const WINDOWS_PLATFORM: NodeJS.Platform = "win32";
const UPDATE_VERSION_DIR_PREFIX = "v";
const DOWNLOAD_PART_SUFFIX = ".part";
const UPDATE_ARIA2_SERVER_STAT_FILE = "updates.server-stat";
const RELEASE_REQUEST_TIMEOUT_MS = 8_000;

type DesktopUpdateProgressReporter = (progress: DesktopUpdateDownloadProgress) => void;
type DesktopUpdateFetch = (url: string, init?: RequestInit) => Promise<Response>;
type DesktopUpdateSpawn = typeof child_process.spawn;
type DesktopUpdateDownloadTarget = {
  arch: WindowsReleaseArch;
  asset: WindowsReleaseDownloadAsset;
  release_url: string;
};
type ActiveDownload = {
  controller: AbortController;
  completion: Promise<void>;
};

export type DesktopUpdateRuntime = {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  execPath: string;
  fetch: DesktopUpdateFetch;
  spawn: DesktopUpdateSpawn;
  resolveProxy: (url: string, signal?: AbortSignal) => Promise<string>;
  aria2ExecutablePath: string;
};

export type DesktopUpdateServiceOptions = {
  appRoot: string;
  updateRootDir: string;
  aria2CacheDirectory: string;
  runtime: Partial<DesktopUpdateRuntime> &
    Pick<DesktopUpdateRuntime, "fetch" | "resolveProxy" | "aria2ExecutablePath">;
};

/** Electron main 独占更新检查、下载状态和更新器启动。 */
export class DesktopUpdateService {
  private readonly app_root: string;
  private readonly update_root_dir: string;
  private readonly aria2_cache_directory: string;
  private readonly runtime: DesktopUpdateRuntime;
  private latest_release: ParsedReleaseSnapshot | null = null;
  private active_check: Promise<DesktopUpdateInfo | null> | null = null;
  private check_controller: AbortController | null = null;
  private active_download: ActiveDownload | null = null;
  private disposed = false;

  public constructor(options: DesktopUpdateServiceOptions) {
    this.app_root = options.appRoot;
    this.update_root_dir = options.updateRootDir;
    this.aria2_cache_directory = options.aria2CacheDirectory;
    this.runtime = {
      platform: options.runtime.platform ?? process.platform,
      arch: options.runtime.arch ?? process.arch,
      execPath: options.runtime.execPath ?? process.execPath,
      fetch: options.runtime.fetch,
      spawn: options.runtime.spawn ?? child_process.spawn,
      resolveProxy: options.runtime.resolveProxy,
      aria2ExecutablePath: options.runtime.aria2ExecutablePath,
    };
  }

  /** 启动期只清理版本目录，保留跨版本复用的更新器。 */
  public async cleanup_berserker_version_dirs(): Promise<void> {
    await cleanup_berserker_version_dirs(this.update_root_dir);
  }

  /** R2 返回非法响应时才顺序降级 GitHub；合法旧版本不会额外请求 GitHub。 */
  public check_update(current_version: string): Promise<DesktopUpdateInfo | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.active_check !== null) return this.active_check;
    const operation = this.read_latest_release(current_version);
    this.active_check = operation;
    const clear = (): void => {
      if (this.active_check === operation) this.active_check = null;
    };
    void operation.then(clear, clear);
    return operation;
  }

  private async read_latest_release(current_version: string): Promise<DesktopUpdateInfo | null> {
    let snapshot: ParsedReleaseSnapshot | null = null;
    for (const url of RELEASE_MANIFEST_URLS) {
      if (this.disposed) break;
      snapshot = await this.fetch_release_snapshot(url);
      if (snapshot !== null) break;
    }
    if (snapshot === null || !is_newer_release(snapshot.latest_version, current_version)) {
      this.latest_release = null;
      return null;
    }
    this.latest_release = snapshot;
    const { latest_version, release_notes, release_url } = snapshot;
    return { latest_version, release_notes, release_url };
  }

  /** 单个清单源的网络、JSON 或结构错误统一交给下一来源恢复。 */
  private async fetch_release_snapshot(url: string): Promise<ParsedReleaseSnapshot | null> {
    const controller = new AbortController();
    this.check_controller = controller;
    const timeout = setTimeout(
      () => controller.abort(new Error("Release request timed out.")),
      RELEASE_REQUEST_TIMEOUT_MS,
    );
    try {
      const response = await this.runtime.fetch(url, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return parse_release_snapshot(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
      if (this.check_controller === controller) this.check_controller = null;
    }
  }

  /** 下载请求只携带已展示的版本，下载源与摘要必须来自 main 缓存的发布快照。 */
  public download_release(
    request: DesktopUpdateDownloadIpcRequest,
    report_progress: DesktopUpdateProgressReporter,
  ): Promise<DesktopUpdateDownloadResult> {
    if (this.disposed) return Promise.reject(new Error("Desktop update service is disposed."));
    if (this.active_download !== null)
      return Promise.reject(new Error("An update download is already in progress."));

    const controller = new AbortController();
    const result = this.perform_download(request, report_progress, controller.signal);
    const operation: ActiveDownload = {
      controller,
      completion: result.then(
        () => undefined,
        () => undefined,
      ),
    };
    this.active_download = operation;
    return result.finally(() => {
      if (this.active_download === operation) this.active_download = null;
    });
  }

  private async perform_download(
    request: DesktopUpdateDownloadIpcRequest,
    report_progress: DesktopUpdateProgressReporter,
    signal: AbortSignal,
  ): Promise<DesktopUpdateDownloadResult> {
    const download_target = await this.resolve_download_target(request);
    if ("status" in download_target) return download_target;

    const version_dir = this.get_version_dir(request.latest_version);
    const zip_file_name = build_windows_release_zip_name(
      request.latest_version,
      download_target.arch,
    );
    const zip_path = path.join(version_dir, zip_file_name);
    const temporary_path = `${zip_path}${DOWNLOAD_PART_SUFFIX}`;
    const stats_path = path.join(this.aria2_cache_directory, UPDATE_ARIA2_SERVER_STAT_FILE);
    await LocalProxyServer.with_server(
      { resolveProxy: this.runtime.resolveProxy },
      async (proxy) => {
        await download_with_aria2({
          target_path: zip_path,
          temporary_path,
          urls: download_target.asset.urls,
          sha256: download_target.asset.sha256,
          server_stat_path: stats_path,
          executable_path: this.runtime.aria2ExecutablePath,
          env: apply_local_proxy_env(process.env, proxy.url),
          signal,
          spawn: this.runtime.spawn,
          on_progress: (progress) =>
            report_progress({ request_id: request.request_id, ...progress }),
        });
      },
      signal,
    );
    const downloaded_bytes = (await fs.stat(zip_path)).size;
    report_progress({
      request_id: request.request_id,
      progress_percent: 100,
      downloaded_bytes,
      total_bytes: downloaded_bytes,
    });
    return {
      status: "downloaded",
      latest_version: request.latest_version,
      release_url: download_target.release_url,
      zip_path,
    };
  }

  /** 退出时先阻止新工作，再沿下载信号统一结束 aria2 与临时代理。 */
  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.check_controller?.abort(new Error("Desktop update service disposed."));
    const download = this.active_download;
    download?.controller.abort(new Error("Desktop update service disposed."));
    await Promise.all([
      ...(this.active_check === null ? [] : [this.active_check]),
      ...(download === null ? [] : [download.completion]),
    ]);
  }

  /** 只接受当前架构的规范更新包，复制更新器后返回延迟启动动作。 */
  public async prepare_berserker(
    request: DesktopUpdateLaunchRequest,
  ): Promise<() => Promise<void>> {
    const target_arch = normalize_windows_release_arch(this.runtime.arch);
    if (target_arch === null) {
      throw new Error("Update package architecture does not match the current application.");
    }
    const expected_zip_path = path.join(
      this.get_version_dir(request.latest_version),
      build_windows_release_zip_name(request.latest_version, target_arch),
    );
    const resolved_zip_path = path.resolve(request.zip_path);
    if (resolved_zip_path !== path.resolve(expected_zip_path))
      throw new Error("Update package does not match the current version and architecture.");
    await fs.access(resolved_zip_path);
    await fs.mkdir(this.update_root_dir, { recursive: true });
    const packaged_berserker_path = path.join(this.app_root, BERSERKER_EXECUTABLE_NAME);
    const user_berserker_path = path.join(this.update_root_dir, BERSERKER_EXECUTABLE_NAME);
    await fs.copyFile(packaged_berserker_path, user_berserker_path);
    const args = ["--zip", resolved_zip_path, "--target", this.app_root];
    return () => spawn_berserker(this.runtime.spawn, user_berserker_path, args);
  }

  private async resolve_download_target(
    request: DesktopUpdateDownloadIpcRequest,
  ): Promise<DesktopUpdateDownloadTarget | DesktopUpdateDownloadResult> {
    const release = this.latest_release;
    if (release === null || release.latest_version !== request.latest_version) {
      throw new Error("No matching checked release is available for download.");
    }
    if (this.runtime.platform !== WINDOWS_PLATFORM) {
      return fallback(release.release_url, "unsupported_platform");
    }
    const target_arch = normalize_windows_release_arch(this.runtime.arch);
    if (target_arch === null) return fallback(release.release_url, "unsupported_arch");
    const asset = release.windows_assets[target_arch];
    if (asset === undefined) return fallback(release.release_url, "missing_windows_zip_url");
    if (!(await can_write_directory(path.dirname(this.runtime.execPath)))) {
      return fallback(release.release_url, "target_dir_not_writable");
    }
    return { arch: target_arch, asset, release_url: release.release_url };
  }

  /** 版本目录只接受规范三段版本，避免 IPC 输入参与路径拼接。 */
  private get_version_dir(version: string): string {
    if (parse_app_version(version)?.value !== version) throw new Error("Invalid update version.");
    return path.join(this.update_root_dir, `${UPDATE_VERSION_DIR_PREFIX}${version}`);
  }
}

export async function cleanup_berserker_version_dirs(update_root_dir: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(update_root_dir, { withFileTypes: true });
  } catch (error) {
    if (is_node_error_code(error, "ENOENT")) return;
    throw error;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(UPDATE_VERSION_DIR_PREFIX))
      .map((entry) =>
        fs.rm(path.join(update_root_dir, entry.name), { force: true, recursive: true }),
      ),
  );
}

function fallback(
  release_url: string,
  reason: DesktopUpdateFallbackReason,
): DesktopUpdateDownloadResult {
  return { status: "fallback_to_release_page", release_url, reason };
}

async function can_write_directory(directory: string): Promise<boolean> {
  try {
    const probe_path = path.join(directory, `.linguagacha_update_probe_${random_id()}`);
    await fs.writeFile(probe_path, "");
    await fs.rm(probe_path, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 更新器确认启动后才解除 main 对其生命周期的持有。 */
async function spawn_berserker(
  spawn: DesktopUpdateSpawn,
  executable_path: string,
  args: string[],
): Promise<void> {
  const child = spawn(executable_path, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  child.unref();
}

function is_node_error_code(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
