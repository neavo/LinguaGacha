import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import type { BackendServices } from "../bootstrap/backend-services";
import type { AgentService } from "../agent/agent-service";
import { register_api_request, type ApiJsonHandler } from "./api-request";
import { register_api_routes } from "./api-routes";

describe("register_api_routes", () => {
  it("注册的公开路由无重复路径，且包含模型条目重排入口", () => {
    const fixture = create_route_fixture();
    const get_paths = fixture.app.routes.map((route) => route.path);
    const post_paths = fixture.post_json.mock.calls.map(([route_path]) => String(route_path));
    const all_paths = [...get_paths, ...post_paths];

    expect(new Set(all_paths).size).toBe(all_paths.length);
    expect(post_paths).toContain("/api/models/entries/reorder");
  });

  it("GET /api/agent/tool-image 转交查询参数并下发禁缓存禁嗅探二进制响应", async () => {
    const fixture = create_route_fixture();
    const bytes = new Uint8Array([137, 80, 78, 71]);
    fixture.read_tool_image.mockReturnValue({ bytes, mime: "image/png" });
    const response = await fixture.app.request(
      "/api/agent/tool-image?chatId=chat-1&entryId=tool%3A1%3Ac1&index=2",
    );

    expect(fixture.read_tool_image).toHaveBeenCalledExactlyOnceWith("tool:1:c1", "2");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("批量任务停止校验非空 run_ids 并返回同一工程快照", async () => {
    const fixture = create_route_fixture();
    const stop = read_post_handler(fixture.post_json, "/api/batch-task/stop");
    await expect(stop({ run_ids: ["translation", "request"] })).resolves.toEqual({
      accepted: true,
      batch_tasks: fixture.batch_task_snapshot,
    });
    await expect(stop({ run_ids: ["", 1] })).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    expect(fixture.stop_tasks).toHaveBeenCalledExactlyOnceWith(["translation", "request"]);
  });

  it("POST 路由把带命令分发逻辑的 Agent 入口正确转交组合根", async () => {
    const fixture = create_route_fixture();
    const message: JsonRecord = { text: '@skill("glossary-audit") 审校' };
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/message")(message),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.input_command).toHaveBeenCalledWith("send", message);

    const queued = { id: "queue-1" };
    await read_post_handler(fixture.post_json, "/api/agent/queue/send")(queued);
    expect(fixture.input_command).toHaveBeenCalledWith("queue_send", queued);

    const continuation = { message: { text: "继续后追加" } };
    await read_post_handler(fixture.post_json, "/api/agent/continue")(continuation);
    expect(fixture.input_command).toHaveBeenCalledWith("continue", continuation);

    const revision = { entryId: "assistant-1", message: { text: "修订" } };
    await read_post_handler(fixture.post_json, "/api/agent/round/revise")(revision);
    expect(fixture.input_command).toHaveBeenCalledWith("revise", revision);
  });

  it("应用设置更新补齐 accepted 与空工程变更列表", () => {
    const fixture = create_route_fixture();
    expect(
      read_post_handler(fixture.post_json, "/api/settings/update")({ app_language: "ZH" }),
    ).toEqual({ settings: { app_language: "ZH" }, accepted: true, changes: [] });
    expect(fixture.update_settings).toHaveBeenCalledWith({ app_language: "ZH" });
  });
});

/** 每个用例独立注册路由，只保留被断言的最小替身。 */
function create_route_fixture() {
  const app = new Hono();
  const post_json = vi.fn();
  const batch_task_snapshot = { revision: 7, activity: null, tasks: [] };
  const stop_tasks = vi.fn(async () => true);
  const input_command = vi.fn(async () => ({ revision: 7 }));
  const read_tool_image = vi.fn();
  const update_settings = vi.fn((request: JsonRecord) => ({ settings: request }));
  const agent = {
    assert_chat_identity: vi.fn(),
    read_tool_image,
    input_command,
  } as unknown as AgentService;
  const services = {
    modelCatalog: {},
    app: { metadata: {}, settings: { update_app_settings: update_settings } },
    lifecycle: {},
    projects: {
      require: (_projectId: string) => ({
        agent,
        batchTasks: { build_snapshot: () => batch_task_snapshot, request_stop: stop_tasks },
      }),
    },
    acp: {},
    model: {},
    runtime: {},
  } as unknown as BackendServices<AgentService>;

  register_api_routes({
    app,
    services,
    personality: { read: vi.fn(), save: vi.fn() },
    skills: {
      delete: vi.fn(),
      snapshot: vi.fn(),
      read_reference_skills: vi.fn(),
      set_enabled: vi.fn(),
      tree: vi.fn(),
      read_file: vi.fn(),
      save_file: vi.fn(),
      change_file: vi.fn(),
      reorder: vi.fn(),
    },
    postJson: post_json,
    request: (method, route, handler) =>
      method === "GET"
        ? register_api_request(app, method, route, handler, (error) => {
            throw error;
          })
        : post_json(route, handler),
    createEventStreamResponse: vi.fn(),
    readLogFiles: vi.fn(),
    readLogPage: vi.fn(),
    readLogDetail: vi.fn(),
    recordRendererError: vi.fn(),
  });
  return {
    app,
    post_json,
    read_tool_image,
    input_command,
    batch_task_snapshot,
    stop_tasks,
    update_settings,
  };
}

/** 读取已注册 POST handler，缺失路径立即给出可定位错误。 */
function read_post_handler(
  post_json: ReturnType<typeof vi.fn>,
  route_path: string,
): ApiJsonHandler {
  const handler = post_json.mock.calls.find(([candidate]) => candidate === route_path)?.[1];
  if (typeof handler !== "function") throw new Error(`POST 路由未注册：${route_path}`);
  return handler as ApiJsonHandler;
}
