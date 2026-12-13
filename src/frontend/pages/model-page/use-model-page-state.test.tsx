import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPageSnapshot } from "@shared/model-page";
import type { ModelSelectionChange } from "@shared/model-selection";
import {
  is_antigravity_risk_open,
  settle_antigravity_risk,
} from "@frontend/features/model-selection/antigravity-risk";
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

function make_snapshot(): ModelPageSnapshot {
  return {
    model_selection: {
      agent: "m-preset",
      agent_batch_translation: null,
      agent_media: null,
      agent_search: null,
    },
    search_models: [
      {
        id: "deepseek",
        name: "DeepSeek",
        docs_url: "",
        icon: null,
        api_key: "no_key_required",
        configured: false,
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
        id: "antigravity",
        provider: "antigravity",
        group: "llm_preset",
        auth: "agyacp",
        name: "Antigravity",
        protocol: "antigravity-acp",
        api_url: "",
        api_key: "",
        models: [create_model_entry_snapshot({ id: "m-ag-1", model_id: "gemini-4-hydrogen" })],
      }),
      create_provider_snapshot({
        id: "user-1",
        provider: "openai",
        group: "llm_user",
        auth: "key",
        name: "My OpenAI",
        protocol: "openai-responses",
        api_url: "https://proxy.example/v1",
        models: [create_model_entry_snapshot({ id: "m-user-1", model_id: "gpt-4.1" })],
      }),
    ],
  };
}

describe("useModelPageState", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useModelPageState>;

  beforeEach(() => {
    reset_model_providers_cache_for_tests();
    container = document.body.appendChild(document.createElement("div"));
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
    settle_antigravity_risk(false);
    await act(async () => root.unmount());
    container.remove();
    api_fetch_mock.mockReset();
    api_get_mock.mockReset();
    push_error_toast_mock.mockReset();
    push_toast_mock.mockReset();
  });

  async function mount(initial = make_snapshot()) {
    api_fetch_mock.mockResolvedValueOnce({ snapshot: initial });
    const Probe = () => {
      latest = useModelPageState();
      return null;
    };
    await act(async () => root.render(<Probe />));
  }

  it("切协议非默认 URL 弹警告、排序提交队列、选模局部同步思考等级并拦截重复提交", async () => {
    const initial = make_snapshot();
    await mount(initial);

    api_fetch_mock.mockResolvedValueOnce({ snapshot: initial });
    await act(async () => {
      await latest.update_provider_patch("user-1", { protocol: "openai-completions" });
    });
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.protocol_changed_check_api_url",
    );

    api_fetch_mock.mockResolvedValueOnce({ snapshot: initial });
    await act(async () => {
      await latest.request_reorder_provider_models("user-1", ["m-user-1"]);
    });
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/models/entries/reorder", {
      provider_id: "user-1",
      ordered_ids: ["m-user-1"],
    });

    const change: ModelSelectionChange = {
      target: "agent",
      entry_id: "m-preset",
      thinking_level: "HIGH",
    };
    api_fetch_mock.mockResolvedValueOnce({
      model_selection: initial.model_selection,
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
    expect(
      latest.snapshot.providers.find((p) => p.id === "chatgpt")!.models[0]!.thinking.level,
    ).toBe("HIGH");

    api_fetch_mock.mockClear();
    await act(async () => {
      await latest.request_select_model_usage(change);
    });
    expect(api_fetch_mock).not.toHaveBeenCalled();

    // 切入 Antigravity 时取消不入队写入，确认后才提交。
    const ag_change: ModelSelectionChange = { target: "agent", entry_id: "m-ag-1" };
    let select_task = latest.request_select_model_usage(ag_change);
    expect(is_antigravity_risk_open()).toBe(true);
    settle_antigravity_risk(false);
    await act(async () => select_task);
    expect(api_fetch_mock).not.toHaveBeenCalled();

    api_fetch_mock.mockResolvedValueOnce({
      model_selection: { ...initial.model_selection, agent: "m-ag-1" },
      search_models: [],
      providers: [],
      models: [],
    });
    select_task = latest.request_select_model_usage(ag_change);
    settle_antigravity_risk(true);
    await act(async () => select_task);
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/models/select", ag_change);
  });

  it("删除最后一个用户供应商弹警告，登出确认后应用重置快照", async () => {
    const initial = make_snapshot();
    await mount(initial);

    act(() => latest.request_delete_provider("user-1"));
    expect(latest.confirm_state).toBeNull();
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.delete_last_provider",
    );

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
