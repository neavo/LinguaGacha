import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPageSnapshot } from "@shared/model-page";
import type { ModelSelectionChange } from "@shared/model-selection";
import {
  create_model_entry_snapshot,
  create_provider_snapshot,
} from "@frontend/pages/model-page/model-test-fixture";
import {
  reset_model_providers_cache_for_tests,
  useModelPageState,
} from "@frontend/pages/model-page/use-model-page-state";

const { api_fetch_mock, api_get_mock, push_error_toast_mock, push_toast_mock, translate } =
  vi.hoisted(() => ({
    api_fetch_mock: vi.fn(),
    api_get_mock: vi.fn(),
    push_error_toast_mock: vi.fn(),
    push_toast_mock: vi.fn(),
    translate: (key: string) => key,
  }));

const runtime_state = vi.hoisted(() => ({
  owner: null as string | null,
  global: { modelTest: false },
}));

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
  api_get: api_get_mock,
}));

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_error_toast_mock,
  push_toast: push_toast_mock,
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: translate }),
}));

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => runtime_state,
}));

vi.mock("@frontend/app/state/model-catalog-store", () => ({
  useModelCatalogRevision: () => "inst-1:1",
}));

function make_snapshot(overrides: Partial<ModelPageSnapshot> = {}): ModelPageSnapshot {
  return {
    model_selection: {
      agent: "m-preset",
      agent_batch_translation: null,
      agent_media: null,
      agent_search: "deepseek",
    },
    search_models: [
      {
        id: "deepseek",
        name: "DeepSeek",
        docs_url: "https://deepseek.com",
        icon: null,
        api_key: "no_key_required",
      },
      {
        id: "exa",
        name: "Exa",
        docs_url: "https://exa.ai",
        icon: null,
        api_key: "no_key_required",
      },
    ],
    providers: [
      create_provider_snapshot({
        id: "chatgpt",
        provider: "chatgpt",
        group: "llm_preset",
        auth: "siwc",
        name: "ChatGPT",
        protocol: "openai-responses",
        api_url: "",
        api_key: "",
        models: [
          create_model_entry_snapshot({
            id: "m-preset",
            model_id: "gpt-6-luna",
            thinking: { level: "LOW" },
          }),
        ],
      }),
      create_provider_snapshot({
        id: "user-1",
        provider: "openai",
        group: "llm_user",
        auth: "key",
        name: "My OpenAI",
        protocol: "openai-responses",
        api_url: "https://proxy.example/v1",
        models: [
          create_model_entry_snapshot({
            id: "m-user-1",
            model_id: "gpt-4.1",
            thinking: { level: "OFF" },
          }),
        ],
      }),
    ],
    ...overrides,
  };
}

describe("useModelPageState", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useModelPageState>;

  beforeEach(() => {
    reset_model_providers_cache_for_tests();
    runtime_state.owner = null;
    runtime_state.global = { modelTest: false };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    api_get_mock.mockResolvedValue({
      providers: [
        {
          provider_id: "openai",
          group: "llm_user",
          auth: "key",
          protocol: "openai-responses",
          urls: { "openai-responses": "https://api.openai.com/v1" },
        },
      ],
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    api_fetch_mock.mockReset();
    api_get_mock.mockReset();
    push_error_toast_mock.mockReset();
    push_toast_mock.mockReset();
  });

  async function mount(initial = make_snapshot()) {
    api_fetch_mock.mockResolvedValueOnce({ snapshot: initial });
    function Probe() {
      latest = useModelPageState();
      return null;
    }
    await act(async () => root.render(<Probe />));
  }

  it("更新供应商协议在非默认 URL 时提示确认地址", async () => {
    const initial = make_snapshot();
    await mount(initial);

    // 切换协议且旧 URL 非默认 -> 弹 warning Toast
    api_fetch_mock.mockResolvedValueOnce({ snapshot: initial });
    await act(async () => {
      await latest.update_provider_patch("user-1", { protocol: "openai-completions" });
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/providers/update", {
      provider_id: "user-1",
      patch: { protocol: "openai-completions" },
    });
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.protocol_changed_check_api_url",
    );

    // 供应商内模型拖拽排序经同一串行写队列提交到 entries/reorder
    api_fetch_mock.mockResolvedValueOnce({ snapshot: initial });
    await act(async () => {
      await latest.request_reorder_provider_models("user-1", ["m-user-1"]);
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/entries/reorder", {
      provider_id: "user-1",
      ordered_ids: ["m-user-1"],
    });
  });

  it("选模写回后局部同步对应供应商子模型的思考等级，并拦截重复提交", async () => {
    const initial = make_snapshot();
    await mount(initial);
    const change: ModelSelectionChange = {
      target: "agent",
      entry_id: "m-preset",
      thinking_level: "HIGH",
    };
    api_fetch_mock.mockResolvedValueOnce({
      model_selection: { ...initial.model_selection, agent: "m-preset" },
      search_models: [],
      providers: [],
      models: [
        {
          id: "m-preset",
          provider_id: "chatgpt",
          provider_name: "ChatGPT",
          model_id: "gpt-6-luna",
          agent_limits: { context_window: 128_000, max_output_tokens: 32_000 },
          thinking_level: "HIGH",
          available_thinking_levels: ["LOW", "HIGH"],
        },
      ],
    });
    await act(async () => {
      await latest.request_select_model_usage(change);
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/select", change);
    const updated_entry = latest.snapshot.providers
      .find((p) => p.id === "chatgpt")!
      .models.find((m) => m.id === "m-preset")!;
    expect(updated_entry.thinking.level).toBe("HIGH");

    // 相同选择与思考等级不再重复发请求
    api_fetch_mock.mockClear();
    await act(async () => {
      await latest.request_select_model_usage(change);
    });
    expect(api_fetch_mock).not.toHaveBeenCalled();
  });

  it("删除最后一个用户供应商弹警告，登出确认后应用重置快照", async () => {
    const initial = make_snapshot();
    await mount(initial);

    // 仅剩 1 个 llm_user 供应商，删除被拦截并弹 warning Toast
    act(() => latest.request_delete_provider("user-1"));
    expect(latest.confirm_state).toBeNull();
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.delete_last_provider",
    );

    // 执行登出确认后应用后端返回的新快照
    act(() => latest.request_logout());
    api_fetch_mock.mockResolvedValueOnce({
      snapshot: { instance_id: "i", revision: 2, connected: false, email: null, login: null },
      models: initial,
    });
    await act(async () => {
      await latest.confirm_dialog();
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/auth/logout", {});
    expect(latest.confirm_state).toBeNull();
  });
});
