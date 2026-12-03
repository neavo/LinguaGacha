import { reset_model_auth_for_tests } from "@frontend/app/state/model-auth-store";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reset_model_providers_cache_for_tests, useModelPageState } from "./use-model-page-state";
import { create_model_snapshot } from "./model-test-fixture";
import type { ModelPageSnapshotResponse } from "@shared/model-page";

const { api_get_mock, api_fetch_mock, push_toast, translate, runtime } = vi.hoisted(() => ({
  api_get_mock: vi.fn().mockResolvedValue({ providers: [] }),
  api_fetch_mock: vi.fn(),
  push_toast: vi.fn(),
  translate: vi.fn<(key: string, params?: Record<string, string>) => string>((key) => key),
  runtime: { revision: 0, owner: null as "agent" | null },
}));

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
  api_get: api_get_mock,
}));

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => runtime,
}));

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast,
  push_toast,
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: translate }),
}));

/** 模拟后端分组与操作权限，刷新时可替换目录事实。 */
function create_snapshot(name = "自定义模型"): ModelPageSnapshotResponse {
  return {
    snapshot: {
      search_models: [],
      model_selection: {
        agent: "preset",
        agent_batch_translation: null,
        agent_search: "deepseek" as const,
        agent_media: null,
      },
      models: [
        create_model_snapshot({
          id: "preset",
          group: "llm_preset",
          provider: "chatgpt",
          protocol: "siwc",
          name: "内置模型",
        }),
        create_model_snapshot({ id: "custom", provider: "custom", name }),
        create_model_snapshot({
          id: "responses",
          provider: "custom",
          protocol: "openai-responses",
          name: "Responses 模型",
        }),
      ],
    },
  };
}

describe("useModelPageState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest_state: ReturnType<typeof useModelPageState> | null = null;

  /** 通过公开 Hook 返回值观察状态。 */
  function Probe(): null {
    latest_state = useModelPageState();
    return null;
  }

  /** 挂载 Hook 并等待首次快照处理完成。 */
  async function render_hook(): Promise<void> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe />));
  }

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    reset_model_auth_for_tests();
    reset_model_providers_cache_for_tests();
    latest_state = null;
    api_get_mock.mockClear();
    api_fetch_mock.mockReset();
    push_toast.mockReset();
    translate.mockClear();
    runtime.owner = null;
  });

  it("搜索测试等待刚提交的密钥保存后才读取配置", async () => {
    const snapshot = create_snapshot();
    api_fetch_mock.mockResolvedValueOnce(snapshot);
    await render_hook();
    api_fetch_mock.mockClear();
    const save = Promise.withResolvers<typeof snapshot>();
    api_fetch_mock
      .mockReturnValueOnce(save.promise)
      .mockResolvedValueOnce({ success: true, result_msg: "ok" });
    await act(async () => {
      const pending = latest_state!.update_search_key("exa", "new-key");
      const test = latest_state!.request_test_model("exa", "search");
      await Promise.resolve();
      expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/models/search/update", {
        id: "exa",
        patch: { api_key: "new-key" },
      });
      save.resolve(snapshot);
      await Promise.all([pending, test]);
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/search/test", { id: "exa" });
  });

  it("退出先进入页面确认，取消不请求，确认后才提交退出", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    api_fetch_mock.mockClear();
    await act(async () => latest_state!.request_logout());
    expect(latest_state!.confirm_state).toEqual({ kind: "logout" });
    expect(api_fetch_mock).not.toHaveBeenCalled();
    await act(async () => latest_state!.close_confirm());
    expect(latest_state!.confirm_state).toBeNull();
    expect(api_fetch_mock).not.toHaveBeenCalled();
    await act(async () => latest_state!.request_logout());
    const reset_models = create_snapshot("退出后的快照").snapshot;
    api_fetch_mock.mockResolvedValueOnce({
      snapshot: {
        instance_id: "logout",
        email: null,
        login: null,
        revision: 1,
        connected: false,
      },
      models: reset_models,
    });
    await act(async () => latest_state!.confirm_dialog());
    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/models/auth/logout", {});
    expect(latest_state!.snapshot).toEqual(reset_models);
    expect(push_toast).not.toHaveBeenCalled();
    expect(latest_state!.confirm_state).toBeNull();
    expect(latest_state!.readonly).toBe(false);
  });

  it("退出失败使用 Toast，确认期间任务开始则拒绝退出", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    await act(async () => latest_state!.request_logout());
    api_fetch_mock.mockRejectedValueOnce(new Error("logout failed"));
    await act(async () => latest_state!.confirm_dialog());
    expect(push_toast).toHaveBeenCalledWith("app.feedback.model_request_failed", expect.any(Error));
    expect(latest_state!.readonly).toBe(false);
    await act(async () => latest_state!.request_logout());
    runtime.owner = "agent";
    await act(async () => root?.render(<Probe />));
    api_fetch_mock.mockClear();
    await act(async () => latest_state!.confirm_dialog());
    expect(api_fetch_mock).not.toHaveBeenCalled();
  });

  it("排序保存期间仍可选择用途，保存失败时保留当前快照", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const before = latest_state!.snapshot;
    let reject!: (error: Error) => void;
    api_fetch_mock.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    let pending!: Promise<void>;
    await act(async () => {
      pending = latest_state!.request_reorder_models(["responses", "custom"]);
    });
    expect(latest_state!.readonly).toBe(false);
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/reorder", {
      ordered_model_ids: ["responses", "custom"],
    });
    await act(async () => {
      reject(new Error("save failed"));
      await pending;
    });
    expect(latest_state!.snapshot).toBe(before);
    expect(latest_state!.readonly).toBe(false);
    expect(push_toast).toHaveBeenCalledOnce();
  });

  it("同帧重复复制只发一次请求，复制期间锁定操作并采用服务端快照", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const before = latest_state!.snapshot;
    const copy = Promise.withResolvers<ReturnType<typeof create_snapshot>>();
    api_fetch_mock.mockReturnValue(copy.promise);
    const request_copy_model = latest_state!.request_copy_model;
    let request!: Promise<void>;
    await act(async () => {
      request = request_copy_model("preset");
      void request_copy_model("preset");
    });
    expect(api_fetch_mock.mock.calls.filter(([path]) => path === "/api/models/copy")).toHaveLength(
      1,
    );
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/copy", { model_id: "preset" });
    expect(latest_state!.readonly).toBe(true);
    expect(latest_state!.snapshot).toBe(before);
    const call_count = api_fetch_mock.mock.calls.length;
    await act(async () => latest_state!.request_copy_model("preset"));
    expect(api_fetch_mock).toHaveBeenCalledTimes(call_count);
    const response = create_snapshot();
    response.snapshot.models.splice(2, 0, create_model_snapshot({ id: "copy" }));
    copy.resolve(response);
    await act(async () => request);
    expect(api_fetch_mock).toHaveBeenCalledTimes(call_count);
    expect(latest_state!.snapshot.models[2]?.id).toBe("copy");
    expect(latest_state!.readonly).toBe(false);
    expect(push_toast).not.toHaveBeenCalled();
  });

  it("复制失败保留当前列表并释放操作状态", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const before = latest_state!.snapshot;
    api_fetch_mock.mockRejectedValueOnce(new Error("offline"));
    await act(async () => latest_state!.request_copy_model("custom"));
    expect(latest_state!.snapshot).toBe(before);
    expect(latest_state!.readonly).toBe(false);
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.copy_failed",
      expect.any(Error),
    );
  });

  it("运行中允许复制配置和测试接口", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    api_fetch_mock.mockClear();
    runtime.owner = "agent";
    await act(async () => root?.render(<Probe />));
    await act(async () => latest_state!.request_copy_model("custom"));
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/models/copy", { model_id: "custom" });
    api_fetch_mock.mockClear();
    expect(latest_state!.readonly).toBe(false);
    expect(latest_state!.test_disabled).toBe(false);
    expect(latest_state!.auth_disabled).toBe(true);
  });

  it("首次加载失败可重试，刷新失败保留已读取模型", async () => {
    api_fetch_mock.mockRejectedValueOnce(new Error("offline"));
    await render_hook();
    expect(latest_state?.load_status).toBe("error");
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.refresh_failed",
      expect.objectContaining({ message: "offline" }),
    );
    api_fetch_mock.mockClear();
    await act(async () => latest_state?.request_copy_model("custom"));
    expect(api_fetch_mock).not.toHaveBeenCalled();
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await act(async () => latest_state?.refresh_snapshot());
    expect(latest_state?.load_status).toBe("ready");
    const snapshot = latest_state?.snapshot;
    api_fetch_mock.mockRejectedValueOnce(new Error("offline"));
    await act(async () => latest_state?.refresh_snapshot());
    expect(api_get_mock).toHaveBeenCalledTimes(1);
    expect(latest_state?.snapshot).toBe(snapshot);
    expect(latest_state?.load_status).toBe("ready");
    expect(push_toast).toHaveBeenCalledWith("app.feedback.refresh_failed", expect.any(Error));
  });

  it("最后一个自定义模型不能删除", async () => {
    const only = create_snapshot();
    only.snapshot.models.pop();
    api_fetch_mock.mockResolvedValueOnce(only);
    await render_hook();
    await act(async () => latest_state?.request_delete_model("custom"));

    expect(latest_state?.confirm_state).toBeNull();
    expect(push_toast).toHaveBeenCalledWith("warning", "model_page.feedback.delete_last_one");
  });

  it("跨模型编辑按序保存，页面只显示后端完整快照", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const initial = latest_state!.snapshot;
    const first = Promise.withResolvers<ReturnType<typeof create_snapshot>>();
    const second = Promise.withResolvers<ReturnType<typeof create_snapshot>>();
    api_fetch_mock
      .mockClear()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    let pending!: Promise<boolean>[];
    await act(async () => {
      pending = [
        latest_state!.update_model_patch("custom", { name: "first" }),
        latest_state!.update_model_patch("responses", { name: "second" }),
      ];
    });
    expect(api_fetch_mock).toHaveBeenCalledTimes(1);
    expect(latest_state!.snapshot).toBe(initial);
    first.resolve(create_snapshot("first"));
    await act(async () => pending[0]);
    expect(api_fetch_mock).toHaveBeenCalledTimes(2);
    const final = create_snapshot("first");
    final.snapshot.models[2]!.name = "second";
    second.resolve(final);
    await act(async () => pending[1]);
    expect(latest_state!.snapshot).toBe(final.snapshot);
  });

  it.each([
    ["https://proxy.example", 1],
    ["https://api.example.test/chat/completions/", 0],
  ] as const)("先保存地址 %s，再切协议时按已保存的地址提醒 %i 次", async (api_url, count) => {
    api_get_mock.mockResolvedValueOnce({
      providers: [
        {
          provider_id: "custom",
          urls: {
            "openai-completions": "https://api.example.test",
            "anthropic-messages": "https://proxy.example",
          },
        },
      ],
    });
    api_fetch_mock.mockResolvedValueOnce(create_snapshot());
    await render_hook();
    const edited = create_snapshot();
    edited.snapshot.models[1]!.api_url = api_url;
    const switched = create_snapshot(); // 两例最终地址相同，提醒取决于切换前保存的地址。
    Object.assign(switched.snapshot.models[1]!, {
      protocol: "anthropic-messages",
      api_url: "https://proxy.example",
    });
    api_fetch_mock.mockResolvedValueOnce(edited).mockResolvedValueOnce(switched);
    await act(async () => {
      await Promise.all([
        latest_state!.update_model_patch("custom", { api_url }),
        latest_state!.update_model_patch("custom", { protocol: "anthropic-messages" }),
      ]);
    });
    expect(push_toast).toHaveBeenCalledTimes(count);
    if (count)
      expect(push_toast).toHaveBeenCalledWith(
        "warning",
        "model_page.feedback.protocol_changed_check_api_url",
      );
  });

  it("保存结果区分成功与失败，失败保留已保存快照并通知一次", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    api_fetch_mock.mockResolvedValueOnce(create_snapshot("已保存"));
    let result = false;
    await act(async () => {
      result = await latest_state!.update_model_patch("custom", { model_id: "next-model" });
    });
    expect(result).toBe(true);
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/update", {
      model_id: "custom",
      patch: { model_id: "next-model" },
    });

    api_fetch_mock.mockRejectedValueOnce(new Error("save failed"));
    await act(async () => {
      result = await latest_state!.update_model_patch("custom", { protocol: "anthropic-messages" });
    });
    expect(result).toBe(false);
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.save_failed",
      expect.any(Error),
    );
    expect(latest_state!.snapshot.models[1]?.name).toBe("已保存");
  });

  it("用途选择复用统一写队列提交并去重，失败保留当前用途快照", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    api_fetch_mock.mockClear();

    await act(async () =>
      latest_state!.request_select_model_usage({ target: "agent", model_id: "preset" }),
    );
    expect(api_fetch_mock).not.toHaveBeenCalled();

    const target = "agent_batch_translation";
    const follow = create_snapshot().snapshot.model_selection;
    api_fetch_mock
      .mockResolvedValueOnce({ model_selection: { ...follow, [target]: "custom" }, models: [] })
      .mockResolvedValueOnce({ model_selection: follow, models: [] });
    // 用户可在第一次保存返回前恢复跟随，第二次去重必须读取队列中的最新快照。
    await act(async () => {
      await Promise.all([
        latest_state!.request_select_model_usage({ target, model_id: "custom" }),
        latest_state!.request_select_model_usage({ target, model_id: null }),
      ]);
    });
    expect(api_fetch_mock.mock.calls).toEqual([
      ["/api/models/select", { target, model_id: "custom" }],
      ["/api/models/select", { target, model_id: null }],
    ]);
    expect(latest_state!.snapshot.model_selection[target]).toBeNull();

    api_fetch_mock.mockRejectedValueOnce(new Error("select failed"));
    await act(async () =>
      latest_state!.request_select_model_usage({
        target,
        model_id: "custom",
      }),
    );
    expect(latest_state!.snapshot.model_selection[target]).toBeNull();
    expect(push_toast).toHaveBeenCalledWith("app.feedback.save_failed", expect.any(Error));
  });

  it("同一模型切换等级后保留保存期间刷新的模型配置", async () => {
    const page = create_snapshot();
    api_fetch_mock.mockResolvedValue(page);
    await render_hook();
    api_fetch_mock.mockClear();
    const save = Promise.withResolvers<unknown>();
    api_fetch_mock.mockReturnValueOnce(save.promise);
    const change = { target: "agent", model_id: "preset", thinking_level: "HIGH" } as const;
    let pending!: Promise<void>;
    await act(async () => {
      pending = latest_state!.request_select_model_usage(change);
    });
    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/models/select", change);
    api_fetch_mock.mockResolvedValueOnce(create_snapshot("刷新后的名称"));
    await act(async () => latest_state!.refresh_snapshot());
    save.resolve({
      model_selection: page.snapshot.model_selection,
      models: [{ id: "preset", thinking_level: "HIGH", available_thinking_levels: ["HIGH"] }],
    });
    await act(async () => pending);
    expect(latest_state!.snapshot.models.find((model) => model.id === "custom")?.name).toBe(
      "刷新后的名称",
    );
    expect(latest_state!.snapshot.models.find((model) => model.id === "preset")).toMatchObject({
      thinking: { level: "HIGH" },
      available_thinking_levels: ["HIGH"],
    });

    api_fetch_mock.mockClear();
    await act(async () => latest_state!.request_select_model_usage(change));
    expect(api_fetch_mock).not.toHaveBeenCalled();
  });
});
