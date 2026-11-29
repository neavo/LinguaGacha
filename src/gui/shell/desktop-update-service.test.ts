import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AppPathService } from "../../backend/app/app-path-service";
import {
  GITHUB_LATEST_RELEASE_URL,
  R2_LATEST_RELEASE_URL,
} from "../../shared/update/release-update";
import {
  DesktopUpdateService,
  cleanup_berserker_version_dirs,
  type DesktopUpdateRuntime,
} from "./desktop-update-service";

afterEach(() => {
  vi.useRealTimers();
});

describe("DesktopUpdateService", () => {
  it.each([
    ["newer", "1.2.3", true],
    ["current", "1.2.4", false],
  ] as const)("R2 返回合法 $0 版本时不请求 GitHub", async (_case, current, available) => {
    using temporary = create_app_root("check-r2");
    const fetch = vi.fn(async () => json_response(release_payload()));
    const service = create_service(temporary.path, { fetch });

    const result = await service.check_update(current);

    expect(result).toEqual(
      available
        ? {
            latest_version: "1.2.4",
            release_notes: "notes",
            release_url: "https://example.com/releases/v1.2.4",
          }
        : null,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      R2_LATEST_RELEASE_URL,
      expect.objectContaining({
        cache: "no-store",
        headers: { Accept: "application/json" },
      }),
    );
  });

  it("R2 网络失败时降级，GitHub 清单非法时返回 null", async () => {
    using temporary = create_app_root("check-failures");
    const fetch = vi.fn(async (url: string) => {
      if (url === R2_LATEST_RELEASE_URL) throw new Error("offline");
      return json_response({ tag_name: "nightly", html_url: "https://example.com" });
    });
    const service = create_service(temporary.path, { fetch });

    await expect(service.check_update("1.2.3")).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("R2 超时后取消请求并降级 GitHub", async () => {
    vi.useFakeTimers();
    using temporary = create_app_root("check-timeout");
    const fetch = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
      if (url === GITHUB_LATEST_RELEASE_URL)
        return Promise.resolve(json_response(release_payload()));
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    const service = create_service(temporary.path, { fetch });
    const checking = service.check_update("1.2.3");

    await vi.advanceTimersByTimeAsync(8_000);

    await expect(checking).resolves.toMatchObject({ latest_version: "1.2.4" });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      R2_LATEST_RELEASE_URL,
      GITHUB_LATEST_RELEASE_URL,
    ]);
  });

  it("真实 aria2 经本机代理从故障 R2 切到 GitHub 源并校验发布", async () => {
    using temporary = create_app_root("download-real");
    const content = Buffer.alloc(5 * 1024 * 1024, "LinguaGacha");
    const sha256 = createHash("sha256").update(content).digest("hex");
    const requests: string[] = [];
    const server = http.createServer((request, response) => {
      requests.push(request.url ?? "");
      if (request.url === "/r2.zip") {
        response.writeHead(503).end();
        return;
      }
      serve_buffer(request, response, content);
    });
    const port = await listen(server);
    try {
      const service = create_service(temporary.path, {
        fetch: async () =>
          json_response(
            release_payload({
              urls: [`http://127.0.0.1:${port}/r2.zip`, `http://127.0.0.1:${port}/gh.zip`],
              digest: sha256,
            }),
          ),
      });
      await service.check_update("1.2.3");
      const progress: number[] = [];

      const result = await service.download_release(download_request(), (value) => {
        progress.push(value.progress_percent);
      });

      expect(result.status).toBe("downloaded");
      if (result.status !== "downloaded") throw new Error("更新包未下载。");
      expect(fs.readFileSync(result.zip_path)).toEqual(content);
      expect(requests.some((url) => url.startsWith("/r2.zip"))).toBe(true);
      expect(requests.some((url) => url.startsWith("/gh.zip"))).toBe(true);
      expect(progress.at(-1)).toBe(100);
      expect(fs.existsSync(`${result.zip_path}.part`)).toBe(false);
      expect(
        fs.existsSync(path.join(temporary.path, "userdata/cache/aria2/updates.server-stat")),
      ).toBe(true);
    } finally {
      await close(server);
    }
  }, 20_000);

  it("dispose 终止在途 aria2 并等待下载收尾", async () => {
    using temporary = create_app_root("download-dispose");
    const started = Promise.withResolvers<void>();
    const kills: number[] = [];
    const spawn = fake_aria2_spawn(({ inputPath, child }) => {
      write_aria2_output(inputPath, "partial");
      child.kill = () => {
        kills.push(1);
        queueMicrotask(() => child.emit("close", null));
        return true;
      };
      started.resolve();
    });
    const service = create_service(temporary.path, {
      spawn,
      fetch: async () => json_response(release_payload()),
    });
    await service.check_update("1.2.3");
    const downloading = service.download_release(download_request(), vi.fn());
    const failed = expect(downloading).rejects.toThrow("disposed");
    await started.promise;

    await service.dispose();

    await failed;
    expect(kills.length).toBeGreaterThan(0);
    expect(
      fs.existsSync(
        path.join(
          temporary.path,
          "userdata/berserker/v1.2.4/LinguaGacha_v1.2.4_Windows_x64.zip.part",
        ),
      ),
    ).toBe(true);
  });

  it("不支持的环境从 main 快照返回发布页回退", async () => {
    using temporary = create_app_root("fallback");
    const blocked_directory = path.join(temporary.path, "blocked");
    fs.writeFileSync(blocked_directory, "not a directory");
    const cases: Array<{
      runtime: Partial<DesktopUpdateRuntime>;
      payload?: unknown;
      reason: string;
    }> = [
      { runtime: { platform: "linux" }, reason: "unsupported_platform" },
      { runtime: { arch: "ia32" }, reason: "unsupported_arch" },
      {
        runtime: {},
        payload: release_payload({ urls: [] }),
        reason: "missing_windows_zip_url",
      },
      {
        runtime: { execPath: path.join(blocked_directory, "app.exe") },
        reason: "target_dir_not_writable",
      },
    ];
    for (const test_case of cases) {
      const service = create_service(temporary.path, {
        ...test_case.runtime,
        fetch: async () => json_response(test_case.payload ?? release_payload()),
      });
      await service.check_update("1.2.3");
      await expect(service.download_release(download_request(), vi.fn())).resolves.toEqual({
        status: "fallback_to_release_page",
        release_url: "https://example.com/releases/v1.2.4",
        reason: test_case.reason,
      });
    }
  });

  it("清理版本目录时保留更新器", async () => {
    using temporary = create_app_root("cleanup");
    const root = path.join(temporary.path, "userdata/berserker");
    fs.mkdirSync(path.join(root, "v1.2.3"), { recursive: true });
    fs.writeFileSync(path.join(root, "berserker.exe"), "exe");

    await cleanup_berserker_version_dirs(root);

    expect(fs.existsSync(path.join(root, "v1.2.3"))).toBe(false);
    expect(fs.existsSync(path.join(root, "berserker.exe"))).toBe(true);
  });

  it("准备更新器后才以当前包和安装目录启动", async () => {
    using temporary = create_app_root("launch");
    const zip_path = path.join(
      temporary.path,
      "userdata/berserker/v1.2.4/LinguaGacha_v1.2.4_Windows_x64.zip",
    );
    fs.mkdirSync(path.dirname(zip_path), { recursive: true });
    fs.writeFileSync(path.join(temporary.path, "berserker.exe"), "berserker");
    fs.writeFileSync(zip_path, "zip");
    const calls: unknown[][] = [];
    const spawn = ((...args: unknown[]) => {
      calls.push(args);
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = vi.fn();
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }) as unknown as DesktopUpdateRuntime["spawn"];
    const service = create_service(temporary.path, { spawn });

    const launch = await service.prepare_berserker({ latest_version: "1.2.4", zip_path });
    expect(calls).toEqual([]);
    await launch();

    expect(calls[0]?.[0]).toBe(path.join(temporary.path, "userdata/berserker/berserker.exe"));
    expect(calls[0]?.[1]).toEqual(["--zip", zip_path, "--target", temporary.path]);
  });

  it("拒绝非规范更新包路径", async () => {
    using temporary = create_app_root("launch-invalid");
    const service = create_service(temporary.path);
    const outside = path.join(temporary.path, "LinguaGacha_v1.2.4_Windows_x64.zip");
    fs.writeFileSync(outside, "zip");

    await expect(
      service.prepare_berserker({ latest_version: "1.2.4", zip_path: outside }),
    ).rejects.toThrow("does not match");
  });
});

function create_app_root(name: string): ReturnType<typeof fs.mkdtempDisposableSync> {
  const temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), `linguagacha-${name}-`));
  fs.writeFileSync(path.join(temporary.path, "app.exe"), "app");
  return temporary;
}

function create_service(
  app_root: string,
  runtime: Partial<DesktopUpdateRuntime> = {},
): DesktopUpdateService {
  const paths = new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
    env: {},
    platform: "win32",
  });
  return new DesktopUpdateService({
    appRoot: app_root,
    updateRootDir: paths.get_berserker_update_root_dir(),
    aria2CacheDirectory: paths.get_aria2_cache_dir(),
    runtime: {
      platform: "win32",
      arch: "x64",
      execPath: path.join(app_root, "app.exe"),
      fetch: async () => json_response(release_payload()),
      resolveProxy: async () => "DIRECT",
      aria2ExecutablePath: path.join(
        process.cwd(),
        "build/dev/resources/workspace/bin",
        `${process.platform}-${process.arch}`,
        "aria2",
        process.platform === "win32" ? "aria2c.exe" : "aria2c",
      ),
      ...runtime,
    },
  });
}

function release_payload(
  options: {
    urls?: string[];
    digest?: string;
  } = {},
): Record<string, unknown> {
  const urls = options.urls ?? [
    "https://r2.example/update.zip",
    "https://github.example/update.zip",
  ];
  return {
    tag_name: "v1.2.4",
    html_url: "https://example.com/releases/v1.2.4",
    body: "notes",
    assets:
      urls.length === 0
        ? []
        : [
            {
              name: "LinguaGacha_v1.2.4_Windows_x64.zip",
              download_urls: urls,
              digest: `sha256:${options.digest ?? "ab".repeat(32)}`,
            },
          ],
  };
}

function json_response(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function download_request() {
  return { request_id: "download-1", latest_version: "1.2.4" };
}

function fake_aria2_spawn(
  run: (args: { inputPath: string; child: EventEmitter & FakeChild }) => void,
): DesktopUpdateRuntime["spawn"] {
  return ((_command: string, args?: readonly string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    }) as EventEmitter & FakeChild;
    const input_path = args?.find((value) => value.startsWith("--input-file="))?.slice(13);
    if (input_path === undefined) throw new Error("缺少 aria2 input file。");
    queueMicrotask(() => run({ inputPath: input_path, child }));
    return child;
  }) as unknown as DesktopUpdateRuntime["spawn"];
}

type FakeChild = {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
};

function write_aria2_output(input_path: string, content: string): void {
  const input = fs.readFileSync(input_path, "utf8");
  const directory = input.match(/^  dir=(.+)$/mu)?.[1];
  const output = input.match(/^  out=(.+)$/mu)?.[1];
  if (directory === undefined || output === undefined) throw new Error("无效 aria2 input file。");
  fs.writeFileSync(path.join(directory, output), content);
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("无效测试地址。");
  return address.port;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function serve_buffer(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  content: Buffer,
): void {
  const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/u);
  if (range === undefined || range === null) {
    response.writeHead(200, { "content-length": content.length, "accept-ranges": "bytes" });
    response.end(content);
    return;
  }
  const start = Number(range[1]);
  const end = range[2] === "" ? content.length - 1 : Number(range[2]);
  const chunk = content.subarray(start, end + 1);
  response.writeHead(206, {
    "content-length": chunk.length,
    "content-range": `bytes ${start}-${end}/${content.length}`,
    "accept-ranges": "bytes",
  });
  response.end(chunk);
}
