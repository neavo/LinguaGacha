import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, inject, it, vi } from "vitest";

import type { AgentFileAttachment } from "../../shared/agent";
import { AppError } from "../../shared/error";
import type { AgentService } from "../agent/agent-service";
import { AppMetadataService } from "../app/app-metadata-service";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import { BackendServices } from "../bootstrap/backend-services";
import { ProjectDatabase } from "../database/database-operations";
import { LogManager } from "../log/log-manager";
import { ApiGatewayServer } from "./api-gateway-server";
import { ApiStreamHub } from "./api-stream-hub";

describe("ApiGatewayServer", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("健康检查、CORS 预检、未知路由 404 及启停幂等，且不越界释放 BackendServices", async () => {
    const { gateway, backend_services } = create_gateway_fixture(create_app_root());
    const dispose = vi.spyOn(backend_services, "dispose");
    const first = await gateway.start();
    await expect(gateway.start()).resolves.toEqual(first);

    await expect((await fetch(`${first.baseUrl}/api/health`)).json()).resolves.toEqual({
      ok: true,
      data: { service: "linguagacha-backend", status: "ok", version: "9.8.7" },
    });

    const preflight = await fetch(`${first.baseUrl}/api/session/project/manifest`, {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Headers": "X-Private-Header" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("GET,POST,OPTIONS");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");

    const missing = await post_json(first.baseUrl, "/api/not-registered", {});
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({
      ok: false,
      error: { code: "request.route_not_found" },
    });

    await gateway.stop();
    await gateway.stop();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("数据库忙返回 423 并保留诊断日志，日志分页/详情与 renderer 异常诊断贯通", async () => {
    const app_root = create_app_root();
    const log_manager = create_log_manager(app_root);
    const { gateway, backend_services } = create_gateway_fixture(app_root, log_manager);
    const warning = vi.spyOn(log_manager, "warning");
    vi.spyOn(backend_services, "create_project").mockRejectedValueOnce(
      new AppError("database.busy", {
        cause: new Error("database is locked"),
        diagnostic_context: { operation: "journal_mode", sqlite_code: 5 },
      }),
    );

    const full_message = `启动完成\n${"完整详情".repeat(400)}\n详情尾部`;
    log_manager.info(full_message, { source: "test" });
    const { baseUrl } = await gateway.start();

    const busy = await post_json(baseUrl, "/api/session/project/create", {});
    expect(busy.status).toBe(423);
    await expect(busy.json()).resolves.toEqual({
      ok: false,
      error: { code: "database.busy", message: "database is locked" },
    });
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        error: expect.objectContaining({
          cause_chain: expect.arrayContaining([
            expect.objectContaining({ message: "database is locked" }),
          ]),
          context: expect.objectContaining({
            diagnostic_context: expect.objectContaining({
              operation: "journal_mode",
              sqlite_code: 5,
            }),
          }),
        }),
      }),
    );

    const date = log_manager.files.list_dates()[0]!;
    expect(await (await post_json(baseUrl, "/api/logs/files", {})).json()).toMatchObject({
      ok: true,
      data: { dates: [date] },
    });
    const page = (await (
      await post_json(baseUrl, "/api/logs/page", { date, direction: "latest" })
    ).json()) as {
      data: { entries: Array<{ id: string; revision: string; message_preview: string }> };
    };
    const info_entry = page.data.entries.find((e) => !e.message_preview.includes("详情尾部"))!;
    expect(
      await (
        await post_json(baseUrl, "/api/logs/detail", {
          id: info_entry.id,
          revision: info_entry.revision,
        })
      ).json(),
    ).toMatchObject({
      data: { detail: { content: full_message, source: "test" } },
    });
    expect((await post_json(baseUrl, "/api/logs/page", { direction: "latest" })).status).toBe(400);

    const diag = await post_json(baseUrl, "/api/diagnostics/renderer-error", {
      source: "scheduler",
      error: { name: "AppError", message: "Missing DTO", stack: "Error: Missing DTO" },
      route: "workbench",
      triggeringEvent: { topic: "project.data_changed", projectRevision: 12 },
    });
    expect(diag.status).toBe(200);
    const latest = (await log_manager.files.read_page({ date, direction: "latest" })).entries.at(
      -1,
    )!;
    expect(latest).toMatchObject({ level: "error", source: "renderer" });
    expect(await log_manager.files.read_detail(latest.id, latest.revision)).toMatchObject({
      error: {
        name: "AppError",
        message: "Missing DTO",
        context: {
          renderer_source: "scheduler",
          route: "workbench",
          triggeringEvent: { topic: "project.data_changed", projectRevision: 12 },
        },
      },
    });
  });

  it("工作区文档、禁缓存配图及二进制附件通过真实 HTTP 原样往返", async () => {
    const { baseUrl, projectId } = await start_agent_gateway();
    await expect(
      (
        await post_json(baseUrl, "/api/agent/workspace/document", {
          chatId: "session",
          projectId,
          path: "work/report.md",
        })
      ).json(),
    ).resolves.toEqual({
      ok: true,
      data: { chatId: "session", path: "work/report.md", content: "# 报告\n检查通过" },
    });

    const raw = Uint8Array.from([0, 255, 1, 128, 13, 10]);
    const image = await fetch(
      `${baseUrl}/api/agent/workspace/image?projectId=${projectId}&chatId=session&path=work%2Fchart.svg`,
    );
    expect(image.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(image.headers.get("Cache-Control")).toBe("no-store");
    expect(image.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await image.arrayBuffer()).equals(raw)).toBe(true);

    const scope = `projectId=${projectId}`;
    const uploaded = (await (
      await fetch(
        `${baseUrl}/api/agent/uploads?${scope}&name=${encodeURIComponent("数据 文件.zip")}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: raw,
        },
      )
    ).json()) as { ok: boolean; data: AgentFileAttachment };
    expect(uploaded).toMatchObject({
      ok: true,
      data: { name: "数据 文件.zip", size: 6, imageMimeType: null },
    });

    const downloaded = await fetch(
      `${baseUrl}/api/agent/uploads/${uploaded.data.uploadId}?${scope}`,
    );
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(raw)).toBe(true);
    expect(downloaded.headers.get("Content-Disposition")).toContain("attachment;");

    const empty = await fetch(`${baseUrl}/api/agent/uploads?${scope}&name=empty.bin`, {
      method: "POST",
      body: new Uint8Array(),
    });
    await expect(empty.json()).resolves.toMatchObject({ ok: true, data: { size: 0 } });
    await expect(
      (await fetch(`${baseUrl}/api/agent/uploads/missing?${scope}`)).json(),
    ).resolves.toMatchObject({ ok: false, error: { code: "file.not_found" } });
  });

  it("事件流推送 keepalive，stop 断开连接后仍等待已进入业务层的 POST handler", async () => {
    const console_error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stderr_write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    cleanups.push(
      () => stderr_write.mockRestore(),
      () => console_error.mockRestore(),
    );
    const { gateway, backend_services } = create_gateway_fixture(create_app_root());
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(backend_services.model, "list_available_models").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return { models: [] };
    });

    const { baseUrl } = await gateway.start();
    const stream = await read_http_stream_until(`${baseUrl}/api/events/stream`, "keepalive");
    expect(stream.status).toBe(200);
    expect(stream.text).toContain(": keepalive");

    const request = post_json(baseUrl, "/api/models/providers/list-available", {
      provider_id: "blocked",
    }).catch(() => undefined);
    await started.promise;

    let stop_completed = false;
    const stopping = gateway.stop().then(() => {
      stop_completed = true;
    });
    await request;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stop_completed).toBe(false);

    release.resolve();
    await stopping;
    expect(stop_completed).toBe(true);
  });

  function create_gateway_fixture(
    app_root: string,
    log_manager: LogManager = create_log_manager(app_root),
  ) {
    const database = new ProjectDatabase("1.0.0");
    const paths = new AppPathService({ appRoot: app_root, builtinRoot: path.resolve("builtin") });
    const backend_services = new BackendServices<AgentService>({
      proxyResolver: { resolveProxy: async () => "DIRECT" },
      paths,
      fontsDirectory: inject("appResources").fontsDirectory,
      metadata: new AppMetadataService(paths),
      appSettingService: new AppSettingService(paths),
      database,
      logManager: log_manager,
      publishEvent: () => undefined,
      openOutputFolder: async () => undefined,
      workerExecution: { kind: "in_process" },
    });
    const skillsService = {
      delete: vi.fn(),
      snapshot: vi.fn(),
      read_reference_skills: vi.fn(),
      set_enabled: vi.fn(),
      tree: vi.fn(),
      read_file: vi.fn(),
      save_file: vi.fn(),
      change_file: vi.fn(),
      reorder: vi.fn(),
    };
    const gateway = new ApiGatewayServer({
      backendServices: backend_services,
      systemSkillsService: { read: vi.fn(), save: vi.fn() },
      skillsService,
      eventStream: new ApiStreamHub(),
    });
    cleanups.push(
      () => database.close(),
      () => backend_services.dispose(),
      () => gateway.stop(),
    );
    return { gateway, backend_services };
  }

  async function start_agent_gateway() {
    const root = create_app_root();
    const { gateway, backend_services } = create_gateway_fixture(root);
    const created = await backend_services.create_project({
      path: path.join(root, "agent.lg"),
      source_paths: [],
    });
    const projectId = (created.project as { projectId: string }).projectId;
    const files = new Map<string, { file: AgentFileAttachment; bytes: Uint8Array }>();
    backend_services.projects.require(projectId).agent = {
      read_workspace_document: () => ({
        chatId: "session",
        path: "work/report.md",
        content: "# 报告\n检查通过",
      }),
      read_workspace_image: () => ({
        mime: "image/svg+xml",
        bytes: Uint8Array.from([0, 255, 1, 128, 13, 10]),
      }),
      async upload_file(name: string, data: ReadableStream<Uint8Array>) {
        const bytes = new Uint8Array(await new Response(data).arrayBuffer());
        const file: AgentFileAttachment = {
          kind: "file",
          name,
          size: bytes.length,
          uploadId: String(files.size),
          path: "uploads/" + name,
          imageMimeType: null,
        };
        files.set(file.uploadId, { file, bytes });
        return file;
      },
      read_upload(id: string) {
        const upload = files.get(id);
        if (!upload) throw new AppError("file.not_found");
        return { file: upload.file, stream: Readable.from([upload.bytes]) };
      },
      assert_chat_identity: (id: unknown) => {
        if (id !== "session") throw new AppError("runtime.cancelled");
      },
      dispose: async () => {},
    } as unknown as AgentService;
    return { ...(await gateway.start()), projectId };
  }

  function create_app_root(): string {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-gateway-test-"));
    fs.writeFileSync(path.join(app_root, "version.txt"), "9.8.7", "utf-8");
    cleanups.push(() => fs.rmSync(app_root, { force: true, recursive: true }));
    return app_root;
  }

  function create_log_manager(app_root: string): LogManager {
    const log_manager = new LogManager({
      consoleWriter: () => undefined,
      logDir: path.join(app_root, "log"),
    });
    cleanups.push(() => log_manager.shutdown());
    return log_manager;
  }
});

function post_json(base_url: string, path_name: string, body: Record<string, unknown>) {
  return fetch(`${base_url}${path_name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function read_http_stream_until(url: string, expected: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    let settled = false;
    let text = "";
    const finish = (err: Error | null, result?: { status: number; text: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      if (err) reject(err);
      else resolve(result!);
    };
    const request = http.get(url, (res) => {
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => {
        text += chunk;
        if (text.includes(expected)) finish(null, { status: res.statusCode ?? 0, text });
      });
      res.on("end", () => finish(new Error(`事件流未收到 ${expected}。`)));
    });
    const timer = setTimeout(() => finish(new Error(`事件流未收到 ${expected}。`)), 1000);
    request.on("error", (err) => finish(err));
  });
}
