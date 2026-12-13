import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionSnapshot } from "@shared/model-selection";
import type { ModelThinkingLevel } from "@domain/model";
import { is_antigravity_risk_open, settle_antigravity_risk } from "./antigravity-risk";
import {
  invalidate_model_selection,
  read_selected_model,
  useModelSelection,
  type ModelSelectionController,
} from "./use-model-selection";

const runtime = vi.hoisted(() => ({ owner: null as "agent" | null }));
const api = vi.hoisted(() => ({ get: vi.fn(), fetch: vi.fn() }));
const push_toast = vi.hoisted(() => vi.fn());

vi.mock("@frontend/app/state/use-desktop-state", () => ({ useRuntimeSnapshot: () => runtime }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_get: api.get, api_fetch: api.fetch }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: push_toast }));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (k: string) => k }),
}));

function snapshot(
  selected: string,
  thinking_level: ModelThinkingLevel = "OFF",
  batch_model_id: string | null = null,
): ModelSelectionSnapshot {
  return {
    search_models: [],
    model_selection: {
      agent: selected,
      agent_batch_translation: batch_model_id,
      agent_search: "deepseek" as const,
      agent_media: null,
    },
    models: [
      {
        id: "preset",
        provider_id: "prov-preset",
        provider_name: "Preset",
        model_id: "preset-model",
        agent_limits: { context_window: 288_000, max_output_tokens: 32_000 },
        thinking_level,
        available_thinking_levels: ["OFF", "HIGH"],
      },
      {
        id: "openai",
        provider_id: "prov-user",
        provider_name: "OpenAI",
        model_id: "gpt-4.1",
        agent_limits: { context_window: 400_000, max_output_tokens: 50_000 },
        thinking_level: "OFF",
        available_thinking_levels: ["OFF", "HIGH"],
      },
    ],
    providers: [
      { id: "prov-preset", group: "llm_preset", name: "Preset", icon: null },
      { id: "prov-user", group: "llm_user", name: "OpenAI", icon: null },
    ],
  };
}

describe("useModelSelection", () => {
  let root: Root;
  let controller!: ModelSelectionController;

  function Probe({ active = true }: { active?: boolean }) {
    controller = useModelSelection(active);
    return null;
  }

  afterEach(async () => {
    settle_antigravity_risk(false);
    if (root) await act(async () => root.unmount());
    api.get.mockReset();
    api.fetch.mockReset();
    push_toast.mockReset();
    runtime.owner = null;
  });

  const mount = async () => {
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
  };

  it("忽略同值选择、阻止并发提交、同步思考等级与批量翻译，失败保留原值", async () => {
    api.get.mockResolvedValue(snapshot("preset"));
    const pending = Promise.withResolvers<ModelSelectionSnapshot>();
    api.fetch.mockReturnValueOnce(pending.promise);
    await mount();

    // 同值跳过，并发只发第一个。
    act(() => {
      void controller.select_model({ target: "agent", entry_id: "preset" });
      void controller.select_model({ target: "agent", entry_id: "openai" });
      void controller.select_model({ target: "agent_media", entry_id: "openai" });
    });
    expect(api.fetch).toHaveBeenCalledExactlyOnceWith("/api/models/select", {
      target: "agent",
      entry_id: "openai",
    });
    expect(controller.updating).toBe(true);
    await act(async () => {
      pending.resolve(snapshot("openai"));
      await Promise.resolve();
    });
    expect(controller.snapshot.model_selection.agent).toBe("openai");
    expect(controller.updating).toBe(false);

    // 组合选择模型与等级，重复同组合跳过。
    api.fetch.mockResolvedValueOnce(snapshot("preset", "HIGH"));
    await act(async () =>
      controller.select_model({ target: "agent", entry_id: "preset", thinking_level: "HIGH" }),
    );
    expect(controller.snapshot.models[0]?.thinking_level).toBe("HIGH");
    await act(async () =>
      controller.select_model({ target: "agent", entry_id: "preset", thinking_level: "HIGH" }),
    );
    expect(api.fetch).toHaveBeenCalledTimes(2);

    // 批量翻译失败保留跟随并反馈错误，成功后支持切回跟随。
    api.fetch.mockRejectedValueOnce(new Error("offline"));
    await act(async () =>
      controller.select_model({ target: "agent_batch_translation", entry_id: "openai" }),
    );
    expect(controller.snapshot.model_selection.agent_batch_translation).toBeNull();
    expect(push_toast).toHaveBeenCalledWith("app.feedback.save_failed", expect.any(Error));

    api.fetch.mockResolvedValueOnce(snapshot("preset", "HIGH", "openai"));
    await act(async () =>
      controller.select_model({ target: "agent_batch_translation", entry_id: "openai" }),
    );
    expect(controller.snapshot.model_selection.agent_batch_translation).toBe("openai");
  });

  it("保活页面返回时补读，模型保存完成后的新容量不被先前查询覆盖", async () => {
    const stale = Promise.withResolvers<ModelSelectionSnapshot>();
    const updated = snapshot("preset");
    updated.models[0]!.agent_limits = { context_window: 192_000, max_output_tokens: 24_000 };
    api.get
      .mockResolvedValueOnce(snapshot("preset"))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(updated);
    await mount();
    await act(async () => root.render(<Probe active={false} />));
    await act(async () => invalidate_model_selection());
    expect(api.get).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Probe />));
    expect(api.get).toHaveBeenCalledTimes(2);
    await act(async () => invalidate_model_selection());
    await act(async () => stale.resolve(snapshot("preset")));
    expect(read_selected_model(controller, "agent")?.agent_limits).toEqual(
      updated.models[0]!.agent_limits,
    );
  });

  it("提交期间收到的刷新延后补读，迟到查询不覆盖新查询或已确认保存", async () => {
    api.get
      .mockResolvedValueOnce(snapshot("preset"))
      .mockResolvedValueOnce(snapshot("preset", "HIGH"));
    const pending = Promise.withResolvers<ModelSelectionSnapshot>();
    api.fetch.mockReturnValueOnce(pending.promise);
    await mount();

    await act(async () => {
      void controller.select_model({ target: "agent", entry_id: "openai" });
    });
    runtime.owner = "agent";
    await act(async () => root.render(<Probe />));
    expect(api.get).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(snapshot("openai")));
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(controller.snapshot.models[0]?.thinking_level).toBe("HIGH");

    // 迟到查询不能覆盖更新后的保存结果。
    const stale = Promise.withResolvers<ModelSelectionSnapshot>();
    api.get.mockReturnValueOnce(stale.promise);
    runtime.owner = null;
    await act(async () => root.render(<Probe />));
    api.fetch.mockResolvedValueOnce(snapshot("openai"));
    await act(async () => controller.select_model({ target: "agent", entry_id: "openai" }));
    await act(async () => stale.resolve(snapshot("preset")));
    expect(controller.snapshot.model_selection.agent).toBe("openai");
  });

  it("read_selected_model 为 null 时回退主控模型，失效 ID 返回 null", () => {
    const base = {
      snapshot: snapshot("preset", "OFF", null),
      loading: false,
      updating: false,
      select_model: vi.fn(async () => undefined),
    };
    expect(read_selected_model(base, "agent_batch_translation")?.id).toBe("preset");
    base.snapshot = snapshot("preset", "OFF", "missing");
    expect(read_selected_model(base, "agent_batch_translation")).toBeNull();
  });

  it("切入 Antigravity 时取消不写入、确认才写入；槽位已在 Antigravity 内不拦截", async () => {
    const with_antigravity = (
      selected: string,
      thinking_level: ModelThinkingLevel = "HIGH",
    ): ModelSelectionSnapshot => {
      const base = snapshot(selected);
      return {
        ...base,
        models: [
          ...base.models,
          {
            id: "ag-1",
            provider_id: "antigravity",
            provider_name: "Antigravity",
            model_id: "gemini-4-hydrogen",
            agent_limits: { context_window: 200_000, max_output_tokens: 32_000 },
            thinking_level,
            available_thinking_levels: ["LOW", "HIGH"],
          },
          {
            id: "ag-2",
            provider_id: "antigravity",
            provider_name: "Antigravity",
            model_id: "gemini-4-helium",
            agent_limits: { context_window: 200_000, max_output_tokens: 32_000 },
            thinking_level: "HIGH",
            available_thinking_levels: ["LOW", "HIGH"],
          },
        ],
        providers: [
          ...base.providers,
          { id: "antigravity", group: "llm_preset", name: "Antigravity", icon: null },
        ],
      };
    };

    api.get.mockResolvedValueOnce(with_antigravity("openai"));
    await mount();

    // 从其他供应商切入：取消放弃提交，确认放行写入。
    let task = controller.select_model({ target: "agent", entry_id: "ag-1" });
    expect(is_antigravity_risk_open()).toBe(true);
    settle_antigravity_risk(false);
    await act(async () => task);
    expect(api.fetch).not.toHaveBeenCalled();

    api.fetch.mockResolvedValueOnce(with_antigravity("ag-1", "HIGH"));
    task = controller.select_model({ target: "agent", entry_id: "ag-1" });
    settle_antigravity_risk(true);
    await act(async () => task);
    expect(api.fetch).toHaveBeenCalledTimes(1);

    // 槽位已在 Antigravity 内时，改思考等级或切换旗下模型均直接写入不拦截。
    api.fetch
      .mockResolvedValueOnce(with_antigravity("ag-1", "LOW"))
      .mockResolvedValueOnce(with_antigravity("ag-2", "HIGH"));
    await act(async () =>
      controller.select_model({ target: "agent", entry_id: "ag-1", thinking_level: "LOW" }),
    );
    await act(async () => controller.select_model({ target: "agent", entry_id: "ag-2" }));
    expect(is_antigravity_risk_open()).toBe(false);
    expect(api.fetch).toHaveBeenCalledTimes(3);
  });
});
