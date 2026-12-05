import type { AgentFileAttachment } from "../../shared/agent";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, inject, it, vi } from "vitest";

import { AppMetadataService } from "../app/app-metadata-service";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import type { AgentService } from "../agent/agent-service";
import { BackendServices } from "../bootstrap/backend-services";
import { ProjectDatabase } from "../database/database-operations";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import { LogManager } from "../log/log-manager";
import { ApiGatewayServer } from "./api-gateway-server";
import { ApiStreamHub } from "./api-stream-hub";
import { AppError } from "../../shared/error";

const IN_PROCESS_WORKER_EXECUTION: BackendWorkerExecution = { kind: "in_process" };

describe("ApiGatewayServer", () => {
  const cleanup_callbacks: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanup_callbacks.length > 0) {
      await cleanup_callbacks.pop()?.();
    }
  });

  it("数据库忙通过 HTTP 返回明确错误并保留服务端诊断日志", async () => {
    const app_root = create_app_root();
    const log_manager = create_log_manager(app_root);
    const { gateway, backend_services } = create_gateway_fixture(
      app_root,
      new ProjectDatabase("1.0.0"),
      log_manager,
    );
    const warning = vi.spyOn(log_manager, "warning");
    vi.spyOn(backend_services, "create_project").mockRejectedValueOnce(
      new AppError("database.busy", {
        cause: new Error("database is locked"),
        diagnostic_context: { operation: "journal_mode", sqlite_code: 5 },
      }),
    );
    const { baseUrl } = await gateway.start();
    const response = await post_json(baseUrl, "/api/session/project/create", {});
    expect(response.status).toBe(423);
    expect(await response.json()).toEqual({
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
  });

  it("响应公开健康检查", async () => {
    const gateway = create_gateway();

    const started = await gateway.start();
    const response = await fetch(`${started.baseUrl}/api/health`);

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        service: "linguagacha-backend",
        status: "ok",
        version: "9.8.7",
      },
    });
  });

  it("文档与配图通过真实 HTTP 返回正文和原始字节，响应不缓存", async () => {
    const { baseUrl, projectId } = await start_agent_gateway();
    const response = await post_json(baseUrl, "/api/agent/workspace/document", {
      chatId: "session",
      projectId,
      path: "work/report.md",
    });
    expect(await response.json()).toEqual({
      ok: true,
      data: { chatId: "session", path: "work/report.md", content: "# 报告\n检查通过" },
    });
    const image = await fetch(
      `${baseUrl}/api/agent/workspace/image?projectId=${projectId}&chatId=session&path=work%2Fchart.svg`,
    );
    expect(image.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(image.headers.get("Cache-Control")).toBe("no-store");
    expect(image.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(
      Buffer.from(await image.arrayBuffer()).equals(Uint8Array.from([0, 255, 1, 128, 13, 10])),
    ).toBe(true);
  });

  it("二进制上传与下载通过真实 HTTP 原样往返，未知身份复用公开错误壳", async () => {
    const { baseUrl, projectId } = await start_agent_gateway();
    const scope = `projectId=${projectId}`;
    const original = Uint8Array.from([0, 255, 1, 128, 13, 10]);
    const response = await fetch(
      `${baseUrl}/api/agent/uploads?${scope}&name=${encodeURIComponent("数据 文件.zip")}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: original,
      },
    );
    const payload = (await response.json()) as { ok: boolean; data: AgentFileAttachment };
    expect(payload.ok).toBe(true);
    expect(payload.data).toMatchObject({ name: "数据 文件.zip", size: 6, imageMimeType: null });
    const downloaded = await fetch(
      `${baseUrl}/api/agent/uploads/${payload.data.uploadId}?${scope}`,
    );
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(original)).toBe(true);
    expect(downloaded.headers.get("Content-Disposition")).toContain("attachment;");
    const empty = await fetch(`${baseUrl}/api/agent/uploads?${scope}&name=empty.bin`, {
      method: "POST",
      body: new Uint8Array(),
    });
    expect(await empty.json()).toMatchObject({ ok: true, data: { size: 0 } });
    const missing = await fetch(`${baseUrl}/api/agent/uploads/missing?${scope}`);
    expect(await missing.json()).toMatchObject({ ok: false, error: { code: "file.not_found" } });
  });

  it("预检请求只暴露公开 CORS 头", async () => {
    const gateway = create_gateway();

    const started = await gateway.start();
    const response = await fetch(`${started.baseUrl}/api/session/project/manifest`, {
      headers: { "Access-Control-Request-Headers": "X-Private-Header" },
      method: "OPTIONS",
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET,POST,OPTIONS");
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");
  });

  it("未知路由返回稳定 request.route_not_found", async () => {
    const gateway = create_gateway();

    const started = await gateway.start();
    const response = await post_json(started.baseUrl, "/api/not-registered", {});
    const body = (await response.json()) as { ok?: boolean; error?: { code?: string } };

    expect(response.status).toBe(404);
    expect(body).toMatchObject({
      ok: false,
      error: { code: "request.route_not_found" },
    });
  });

  it("文件查询提供轻量摘要和完整详情", async () => {
    const app_root = create_app_root();
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager(app_root);
    const full_message = `启动完成\n${"完整详情".repeat(400)}\n详情尾部`;
    log_manager.info(full_message, { source: "test" });
    const gateway = create_gateway_fixture(app_root, database, log_manager).gateway;

    const started = await gateway.start();
    const response = await post_json(started.baseUrl, "/api/logs/page", {
      date: log_manager.files.list_dates()[0]!,
      direction: "latest",
    });
    const page = (await response.json()) as {
      data: { entries: Array<{ id: string; revision: string; message_preview: string }> };
    };
    expect(response.status).toBe(200);
    expect(page.data.entries).toHaveLength(1);
    expect(page.data.entries[0]?.message_preview).not.toContain("详情尾部");
    const dates_response = await post_json(started.baseUrl, "/api/logs/files", {});
    expect(await dates_response.json()).toMatchObject({
      ok: true,
      data: { dates: log_manager.files.list_dates() },
    });
    const detail_response = await post_json(started.baseUrl, "/api/logs/detail", {
      id: page.data.entries[0]!.id,
      revision: page.data.entries[0]!.revision,
    });
    const detail_body = (await detail_response.json()) as {
      data?: { detail?: { content?: string; source?: string } };
    };
    expect(detail_body.data?.detail).toMatchObject({
      content: full_message,
      source: "test",
    });
    const missing_date = await post_json(started.baseUrl, "/api/logs/page", {
      direction: "latest",
    });
    expect(missing_date.status).toBe(400);
  });

  it("接收 renderer 异常诊断并写入统一日志", async () => {
    const app_root = create_app_root();
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager(app_root);
    const gateway = create_gateway_fixture(app_root, database, log_manager).gateway;

    const started = await gateway.start();
    const response = await post_json(started.baseUrl, "/api/diagnostics/renderer-error", {
      source: "scheduler",
      error: {
        name: "AppError",
        message: "Missing complete item DTO.",
        stack: "Error: Missing complete item DTO.\n    at applyProjectChangeBatch",
      },
      route: "workbench",
      triggeringEvent: {
        topic: "project.data_changed",
        updatedSections: ["items"],
        projectRevision: 12,
      },
    });

    const [event] = (
      await log_manager.files.read_page({
        date: log_manager.files.list_dates()[0]!,
        direction: "latest",
      })
    ).entries;
    const detail =
      event === undefined ? null : await log_manager.files.read_detail(event.id, event.revision);
    expect(response.status).toBe(200);
    expect(event).toMatchObject({ level: "error", source: "renderer" });
    expect(detail).toMatchObject({
      error: {
        name: "AppError",
        message: "Missing complete item DTO.",
        context: {
          renderer_source: "scheduler",
          route: "workbench",
          triggeringEvent: {
            topic: "project.data_changed",
            updatedSections: ["items"],
            projectRevision: 12,
          },
        },
      },
    });
  });

  it("事件流提供 keepalive 并在 Gateway 退出时关闭", async () => {
    const gateway = create_gateway();

    const started = await gateway.start();
    const stream = await read_http_stream_until(
      `${started.baseUrl}/api/events/stream`,
      "keepalive",
    );

    expect(stream).toMatchObject({ status: 200 });
    expect(stream.text).toContain(": keepalive");
    await expect(gateway.stop()).resolves.toBeUndefined();
  });

  it("stop 断开连接后仍等待已进入业务层的 POST handler", async () => {
    const console_error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stderr_write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    cleanup_callbacks.push(
      () => stderr_write.mockRestore(),
      () => console_error.mockRestore(),
    );
    const fixture = create_gateway_fixture(create_app_root(), new ProjectDatabase("1.0.0"));
    /** 让测试等待处理器真正进入在途阶段。 */
    let mark_handler_started: () => void = () => undefined;
    const handler_started = new Promise<void>((resolve) => {
      mark_handler_started = resolve;
    });
    /** 由测试主动释放请求，验证关闭等待语义。 */
    let release_handler: () => void = () => undefined;
    const handler_block = new Promise<void>((resolve) => {
      release_handler = resolve;
    });
    vi.spyOn(fixture.backend_services.model, "list_available_models").mockImplementation(
      async () => {
        mark_handler_started();
        await handler_block;
        return { models: [] };
      },
    );
    const started = await fixture.gateway.start();
    const request = post_json(started.baseUrl, "/api/models/providers/list-available", {
      provider_id: "blocked",
    }).then(
      () => undefined,
      () => undefined,
    );
    await handler_started;

    let stop_completed = false;
    const stopping = fixture.gateway.stop().then(() => {
      stop_completed = true;
    });
    await request;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stop_completed).toBe(false);

    release_handler();
    await stopping;
    expect(stop_completed).toBe(true);
  });

  it("stop 只释放公开监听器，不越界释放 BackendServices", async () => {
    const dispose = vi.fn(async () => undefined);
    const gateway = new ApiGatewayServer({
      backendServices: { dispose } as unknown as BackendServices<AgentService>,
      personalityService: { read: vi.fn(), save: vi.fn() },
      skillsService: stub_skills_service(),
      eventStream: new ApiStreamHub(),
    });

    await gateway.stop();

    expect(dispose).not.toHaveBeenCalled();
  });

  it("重复启动保持同一本机入口且停止幂等", async () => {
    const gateway = create_gateway();
    const first = await gateway.start();

    await expect(gateway.start()).resolves.toEqual(first);
    await expect(gateway.stop()).resolves.toBeUndefined();
    await expect(gateway.stop()).resolves.toBeUndefined();
  });

  /** 为生命周期测试创建可自动释放的网关。 */
  function create_gateway(): ApiGatewayServer {
    return create_gateway_fixture(create_app_root(), new ProjectDatabase("1.0.0")).gateway;
  }

  /** 组合真实后端服务，隔离 Agent 与宿主能力。 */
  function create_gateway_fixture(
    app_root: string,
    database: ProjectDatabase,
    log_manager: LogManager = create_log_manager(app_root),
  ): { gateway: ApiGatewayServer; backend_services: BackendServices<AgentService> } {
    const paths = new AppPathService({
      appRoot: app_root,
      builtinRoot: path.resolve("builtin"),
    });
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
      workerExecution: IN_PROCESS_WORKER_EXECUTION,
    });
    const gateway = new ApiGatewayServer({
      backendServices: backend_services,
      personalityService: { read: vi.fn(), save: vi.fn() },
      skillsService: stub_skills_service(),
      eventStream: new ApiStreamHub(),
    });
    cleanup_callbacks.push(
      async () => await database.close(),
      () => backend_services.dispose(),
      () => gateway.stop(),
    );
    return { gateway, backend_services };
  }

  /** 网关生命周期用例只需要注册技能路由。 */
  function stub_skills_service() {
    return {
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
  }

  /** 通过真实工程注册与 HTTP 路由验证传输，文件由测试端提供已知字节。 */
  async function start_agent_gateway() {
    const root = create_app_root();
    const { gateway, backend_services } = create_gateway_fixture(
      root,
      new ProjectDatabase("1.0.0"),
    );
    const created = await backend_services.create_project({
      path: path.join(root, "agent.lg"),
      source_paths: [],
    });
    const projectId = (created.project as { projectId: string }).projectId;
    const files = new Map<string, { file: AgentFileAttachment; bytes: Uint8Array }>();
    const chat = {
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
    };
    backend_services.projects.require(projectId).agent = {
      ...chat,
      assert_chat_identity: (id: unknown) => {
        if (id !== "session") throw new AppError("runtime.cancelled");
      },
      dispose: async () => {},
    } as unknown as AgentService;
    return { ...(await gateway.start()), projectId };
  }

  /** 每个网关使用独立临时根目录。 */
  function create_app_root(): string {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-gateway-test-"));
    fs.writeFileSync(path.join(app_root, "version.txt"), "9.8.7", "utf-8");
    cleanup_callbacks.push(() => fs.rmSync(app_root, { force: true, recursive: true }));
    return app_root;
  }

  /** 登记日志释放，避免网关测试残留文件句柄。 */
  function create_log_manager(app_root: string): LogManager {
    const log_manager = new LogManager({
      consoleWriter: () => undefined,
      logDir: path.join(app_root, "log"),
    });
    cleanup_callbacks.push(() => log_manager.shutdown());
    return log_manager;
  }

  /** 通过真实 HTTP 边界提交 JSON。 */
  async function post_json(
    base_url: string,
    path_name: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return await fetch(`${base_url}${path_name}`, {
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
  }

  /** 收到目标帧即关闭流，并以超时结束失效订阅。 */
  async function read_http_stream_until(
    url: string,
    expected_text: string,
  ): Promise<{ status: number; text: string }> {
    return await new Promise<{ status: number; text: string }>((resolve, reject) => {
      let settled = false;
      let text = "";
      const request = http.get(url, (response) => {
        const status = response.statusCode ?? 0;
        response.setEncoding("utf-8");
        response.on("data", (chunk: string) => {
          text += chunk;
          if (!settled && text.includes(expected_text)) {
            settled = true;
            clearTimeout(timeout_id);
            request.destroy();
            resolve({ status, text });
          }
        });
        response.on("end", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout_id);
            reject(new Error(`事件流未收到 ${expected_text}。`));
          }
        });
      });
      const timeout_id = setTimeout(() => {
        if (!settled) {
          settled = true;
          request.destroy();
          reject(new Error(`事件流未收到 ${expected_text}。`));
        }
      }, 1000);
      request.on("error", (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout_id);
          reject(error);
        }
      });
    });
  }
});
