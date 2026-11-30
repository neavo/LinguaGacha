import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useModelPageState } from "./use-model-page-state";
import { create_model_snapshot } from "./model-test-fixture";
import type { ModelPageSnapshotResponse } from "@shared/model-page";

const { api_fetch_mock, push_toast, translate, runtime } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_toast: vi.fn(),
  translate: vi.fn<(key: string, params?: Record<string, string>) => string>((key) => key),
  runtime: { revision: 0, owner: null as "agent" | null },
}));

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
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
      models: [
        create_model_snapshot({ id: "preset", name: "内置模型" }),
        create_model_snapshot({ id: "custom", type: "CUSTOM_OPENAI", name, can_reset: false }),
        create_model_snapshot({
          id: "responses",
          type: "CUSTOM_OPENAI_RESPONSES",
          api_format: "OpenAIResponses",
          name: "Responses 模型",
          can_reset: false,
        }),
      ],
    },
  };
}

/** 手动控制请求完成顺序，验证刷新和保存之间的竞争。 */
function create_deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((promise_resolve) => {
    resolve = promise_resolve;
  });
  return { promise, resolve };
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
    await act(async () => {
      root?.render(<Probe />);
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    latest_state = null;
    api_fetch_mock.mockReset();
    push_toast.mockReset();
    translate.mockClear();
    runtime.owner = null;
  });

  it("退出先进入页面确认，取消不请求，确认后才提交退出", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    api_fetch_mock.mockClear();
    await act(async () => latest_state!.request_logout());
    expect(latest_state!.confirm_state).toEqual({ kind: "logout", model_id: null });
    expect(api_fetch_mock).not.toHaveBeenCalled();
    await act(async () => latest_state!.close_confirm());
    expect(latest_state!.confirm_state.kind).toBeNull();
    expect(api_fetch_mock).not.toHaveBeenCalled();
    await act(async () => latest_state!.request_logout());
    api_fetch_mock.mockResolvedValueOnce({
      snapshot: {
        instance_id: "logout",
        revision: 1,
        connected: false,
      },
    });
    await act(async () => latest_state!.confirm_dialog());
    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/models/auth/logout", {});
    expect(push_toast).not.toHaveBeenCalled();
    expect(latest_state!.confirm_state.kind).toBeNull();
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

  /** 同组模型隔着另一分组，验证重排不会移动其它分组的位置。 */
  function create_reorder_snapshot() {
    const payload = create_snapshot();
    payload.snapshot.models.push(
      create_model_snapshot({
        id: "second",
        type: "CUSTOM_OPENAI",
        name: "第二模型",
        can_reset: false,
      }),
    );
    return payload;
  }

  it.each([["custom"], ["custom", "custom"], ["custom", "preset"]])(
    "拒绝成员不完整、重复或跨分组的重排：%j",
    async (...ids) => {
      api_fetch_mock.mockResolvedValue(create_reorder_snapshot());
      await render_hook();
      const before = latest_state!.snapshot;
      api_fetch_mock.mockClear();
      await act(async () => latest_state!.request_reorder_models("CUSTOM_OPENAI", ids));
      expect(latest_state!.snapshot).toBe(before);
      expect(api_fetch_mock).not.toHaveBeenCalled();
    },
  );

  it("重排只移动当前分组，提交失败后恢复原顺序并解除忙碌状态", async () => {
    api_fetch_mock.mockResolvedValue(create_reorder_snapshot());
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
      pending = latest_state!.request_reorder_models("CUSTOM_OPENAI", ["second", "custom"]);
    });
    expect(latest_state!.snapshot.models.map((model) => model.id)).toEqual([
      "preset",
      "second",
      "responses",
      "custom",
    ]);
    expect(latest_state!.readonly).toBe(true);
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/reorder", {
      ordered_model_ids: ["second", "custom"],
    });
    await act(async () => {
      reject(new Error("save failed"));
      await pending;
    });
    expect(latest_state!.snapshot).toBe(before);
    expect(latest_state!.readonly).toBe(false);
    expect(push_toast).toHaveBeenCalledOnce();
  });

  it("复制期间锁定操作，成功提示目标分类和服务端避重后的副本名称", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const before = latest_state!.snapshot;
    const copy = create_deferred<
      ReturnType<typeof create_snapshot> & { copied_model_id: string }
    >();
    api_fetch_mock.mockReturnValue(copy.promise);
    let request!: Promise<void>;
    await act(async () => {
      request = latest_state!.request_copy_model("preset");
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/copy", { model_id: "preset" });
    expect(latest_state!.readonly).toBe(true);
    expect(latest_state!.snapshot).toBe(before);
    const call_count = api_fetch_mock.mock.calls.length;
    await act(async () => latest_state!.request_copy_model("preset"));
    expect(api_fetch_mock).toHaveBeenCalledTimes(call_count);
    const response = { ...create_snapshot(), copied_model_id: "copy" };
    response.snapshot.models.splice(
      2,
      0,
      create_model_snapshot({
        id: "copy",
        type: "CUSTOM_OPENAI",
        name: "内置模型_副本_2",
        can_reset: false,
      }),
    );
    copy.resolve(response);
    await act(async () => request);
    expect(latest_state!.snapshot).toMatchObject(response.snapshot);
    expect(latest_state!.readonly).toBe(false);
    expect(push_toast).toHaveBeenCalledWith("success", "model_page.feedback.copy_success");
    expect(
      translate.mock.calls.find(([key]) => key === "model_page.feedback.copy_success")?.[1],
    ).toEqual({
      CATEGORY: "app.model.type.openai",
      NAME: "内置模型_副本_2",
    });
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
    expect(latest_state?.snapshot).toBe(snapshot);
    expect(latest_state?.load_status).toBe("ready");
    expect(push_toast).toHaveBeenCalledWith("app.feedback.refresh_failed", expect.any(Error));
  });

  it("加载并分组模型，自定义分组内唯一模型不能删除", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();

    expect(
      latest_state?.grouped_categories.find(
        (category) => category.type === "CUSTOM_OPENAI_RESPONSES",
      ),
    ).toMatchObject({
      models: [{ id: "responses", api_format: "OpenAIResponses" }],
    });
    await act(async () => latest_state?.request_delete_model("custom"));

    expect(latest_state?.confirm_state).toEqual({ kind: null, model_id: null });
    expect(push_toast).toHaveBeenCalledWith("warning", "model_page.feedback.delete_last_one");
  });

  it("刷新下架预设的操作能力，允许删除预设分组最后一项", async () => {
    const response = create_snapshot();
    api_fetch_mock.mockResolvedValue(response);
    await render_hook();
    expect(latest_state?.snapshot.models[0]).toMatchObject({ can_reset: true });
    response.snapshot.models[0]!.can_reset = false;
    await act(async () => latest_state?.refresh_snapshot());
    expect(latest_state?.snapshot.models[0]).toMatchObject({ type: "PRESET", can_reset: false });
    await act(async () => latest_state?.request_delete_model("preset"));
    expect(latest_state?.confirm_state).toEqual({ kind: "delete", model_id: "preset" });
    expect(push_toast).not.toHaveBeenCalled();
  });

  it("乐观更新合并 Agent 容量并保留同组字段", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const update = create_deferred<ReturnType<typeof create_snapshot>>();
    api_fetch_mock.mockReturnValue(update.promise);

    let request!: Promise<boolean>;
    await act(async () => {
      request = latest_state!.update_model_patch("custom", {
        agent: { context_window: 300_000 },
      });
      await Promise.resolve();
    });
    expect(latest_state?.snapshot.models[1]?.agent).toEqual({
      context_window: 300_000,
      max_output_tokens: 0,
    });

    update.resolve(create_snapshot());
    await act(async () => request);
  });

  it("并发更新只接受同一模型最后一次请求的回包", async () => {
    api_fetch_mock.mockResolvedValue(create_snapshot());
    await render_hook();
    const first = create_deferred<ReturnType<typeof create_snapshot>>();
    const second = create_deferred<ReturnType<typeof create_snapshot>>();
    api_fetch_mock.mockImplementation(async (_path: string, body: { patch?: { name?: string } }) =>
      body.patch?.name === "第一次" ? first.promise : second.promise,
    );

    let first_update!: Promise<boolean>;
    let second_update!: Promise<boolean>;
    await act(async () => {
      first_update = latest_state!.update_model_patch("custom", { name: "第一次" });
      second_update = latest_state!.update_model_patch("custom", { name: "第二次" });
      await Promise.resolve();
    });
    expect(latest_state?.snapshot.models[1]?.name).toBe("第二次");

    second.resolve(create_snapshot("服务端第二次"));
    await act(async () => expect(second_update).resolves.toBe(true));
    first.resolve(create_snapshot("服务端第一次"));
    await act(async () => expect(first_update).resolves.toBe(false));

    expect(latest_state?.snapshot.models[1]?.name).toBe("服务端第二次");
  });

  it("保存结果区分成功与失败，失败只通知一次并回读快照", async () => {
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
      result = await latest_state!.update_model_patch("custom", { model_id: "broken" });
    });
    expect(result).toBe(false);
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.save_failed",
      expect.any(Error),
    );
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/snapshot", {});
  });
});
