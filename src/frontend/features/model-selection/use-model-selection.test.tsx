import { type JSX, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelSelectionSnapshot } from "@shared/model-selection";
import type { ModelThinkingLevel } from "@domain/model";
import { useModelSelection } from "./use-model-selection";

const runtime = vi.hoisted(() => ({ owner: null as "agent" | null }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => runtime,
}));

const api = vi.hoisted(() => ({ get: vi.fn(), fetch: vi.fn() }));
const push_toast = vi.hoisted(() => vi.fn());
const translate = vi.hoisted(() => (key: string) => key);

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_get: api.get,
  api_fetch: api.fetch,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: translate }),
}));

describe("useModelSelection", () => {
  let root: ReturnType<typeof createRoot>;

  afterEach(async () => {
    await act(async () => root.unmount());
    api.get.mockReset();
    api.fetch.mockReset();
    push_toast.mockReset();
    runtime.owner = null;
  });

  it("不提交当前模型、阻止并发且只在后端回包后更新", async () => {
    api.get.mockResolvedValue(snapshot("preset"));
    const update = Promise.withResolvers<ModelSelectionSnapshot>();
    api.fetch.mockReturnValue(update.promise);
    const container = await render_probe();
    expect(container.textContent).toContain("preset:OFF:false");

    act(() => {
      find_button(container, "same").click();
      find_button(container, "change").click();
      find_button(container, "other").click();
    });

    expect(api.fetch).toHaveBeenCalledOnce();
    expect(api.fetch).toHaveBeenCalledWith("/api/models/select", {
      target: "agent",
      model_id: "openai",
    });
    expect(container.textContent).toContain("preset:OFF:true");

    await act(async () => {
      update.resolve(snapshot("openai"));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("openai:OFF:false");
  });

  it("批量翻译选择以保存结果回显，失败保留跟随并允许重试", async () => {
    api.get.mockResolvedValue(snapshot("preset"));
    api.fetch.mockRejectedValueOnce(new Error("offline"));
    const container = await render_probe();
    await act(async () => find_button(container, "batch").click());
    expect(api.fetch).toHaveBeenLastCalledWith("/api/models/select", {
      target: "agent_batch_translation",
      model_id: "openai",
    });
    expect(container.querySelector("output")?.textContent).toBe("follow");
    expect(push_toast).toHaveBeenCalledWith("app.feedback.save_failed", expect.any(Error));
    api.fetch.mockResolvedValueOnce(snapshot("preset", "OFF", "openai"));
    await act(async () => find_button(container, "batch").click());
    expect(container.querySelector("output")?.textContent).toBe("openai");
    api.fetch.mockResolvedValueOnce(snapshot("preset"));
    await act(async () => find_button(container, "follow").click());
    expect(api.fetch).toHaveBeenLastCalledWith("/api/models/select", {
      target: "agent_batch_translation",
      model_id: null,
    });
    expect(container.querySelector("output")?.textContent).toBe("follow");
  });

  it("组合选择比较模型和等级，并用回包更新共享等级", async () => {
    api.get.mockResolvedValue(snapshot("preset"));
    api.fetch.mockResolvedValueOnce(snapshot("preset", "HIGH"));
    const container = await render_probe();
    await act(async () => find_button(container, "combined").click());
    expect(api.fetch).toHaveBeenLastCalledWith("/api/models/select", {
      target: "agent",
      model_id: "preset",
      thinking_level: "HIGH",
    });
    expect(container.textContent).toContain("preset:HIGH:false");
    await act(async () => find_button(container, "combined").click());
    expect(api.fetch).toHaveBeenCalledOnce();
    api.fetch.mockResolvedValueOnce(snapshot("openai"));
    await act(async () => find_button(container, "saved-level").click());
    expect(api.fetch).toHaveBeenLastCalledWith("/api/models/select", {
      target: "agent",
      model_id: "openai",
      thinking_level: "OFF",
    });
    expect(container.textContent).toContain("openai:OFF:false");
  });

  it("选模期间收到的刷新在提交结束后补读一次", async () => {
    api.get
      .mockResolvedValueOnce(snapshot("preset"))
      .mockResolvedValueOnce(snapshot("preset", "HIGH"));
    const pending = Promise.withResolvers<ModelSelectionSnapshot>();
    api.fetch.mockReturnValueOnce(pending.promise);
    const container = await render_probe();
    await act(async () => find_button(container, "change").click());
    runtime.owner = "agent";
    await act(async () => root.render(<Probe />));
    expect(api.get).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(snapshot("openai")));
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("preset:HIGH:false");
  });

  it("运行结束后刷新持久化选择，并隔离运行期间的迟到查询", async () => {
    api.get.mockResolvedValueOnce(snapshot("preset"));
    const container = await render_probe();
    const stale = Promise.withResolvers<ModelSelectionSnapshot>();
    api.get.mockReturnValueOnce(stale.promise);
    runtime.owner = "agent";
    await act(async () => root.render(<Probe />));
    api.get.mockResolvedValueOnce(snapshot("openai"));
    runtime.owner = null;
    await act(async () => root.render(<Probe />));
    expect(container.textContent).toContain("openai:OFF:false");
    await act(async () => stale.resolve(snapshot("preset")));
    expect(container.textContent).toContain("openai:OFF:false");
  });

  it("运行中保存设置后，较早查询不能覆盖已确认的选择", async () => {
    api.get.mockResolvedValueOnce(snapshot("preset"));
    const container = await render_probe();
    const stale = Promise.withResolvers<ModelSelectionSnapshot>();
    api.get.mockReturnValueOnce(stale.promise);
    runtime.owner = "agent";
    await act(async () => root.render(<Probe />));
    api.fetch.mockResolvedValueOnce(snapshot("openai"));
    await act(async () => find_button(container, "change").click());
    await act(async () => stale.resolve(snapshot("preset")));
    expect(container.textContent).toContain("openai:OFF:false");
  });

  async function render_probe(): Promise<HTMLDivElement> {
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root.render(<Probe />));
    return container;
  }
});

/** 通过可点击入口观察模型控制器的公开状态。 */
function Probe(): JSX.Element {
  const controller = useModelSelection();
  const selected = controller.snapshot.models.find(
    (model) => model.id === controller.snapshot.model_selection.agent,
  );
  return (
    <div>
      <button
        onClick={() =>
          void controller.select_model({
            target: "agent",
            model_id: "preset",
            thinking_level: "HIGH",
          })
        }
      >
        combined
      </button>
      <button
        onClick={() =>
          void controller.select_model({
            target: "agent",
            model_id: "openai",
            thinking_level: "OFF",
          })
        }
      >
        saved-level
      </button>
      <output>{controller.snapshot.model_selection.agent_batch_translation ?? "follow"}</output>
      <button
        onClick={() =>
          void controller.select_model({ target: "agent_batch_translation", model_id: "openai" })
        }
      >
        batch
      </button>
      <button
        onClick={() =>
          void controller.select_model({ target: "agent_batch_translation", model_id: null })
        }
      >
        follow
      </button>
      <span>{`${controller.snapshot.model_selection.agent}:${selected?.thinking_level ?? "OFF"}:${controller.updating.toString()}`}</span>
      <button onClick={() => void controller.select_model({ target: "agent", model_id: "preset" })}>
        same
      </button>
      <button onClick={() => void controller.select_model({ target: "agent", model_id: "openai" })}>
        change
      </button>
      <button
        onClick={() => void controller.select_model({ target: "agent_media", model_id: "openai" })}
      >
        other
      </button>
    </div>
  );
}

/** 构造后端窄回包，覆盖用途与思考等级。 */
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
        provider: "openai",
        group: "llm_preset",
        name: "Preset",
        agent_limits: { context_window: 288_000, max_output_tokens: 32_000 },
        thinking_level,
        available_thinking_levels: ["OFF", "HIGH"],
      },
      {
        id: "openai",
        provider: "custom",
        group: "llm_user",
        name: "OpenAI",
        agent_limits: { context_window: 400_000, max_output_tokens: 50_000 },
        thinking_level: "OFF",
        available_thinking_levels: ["OFF", "HIGH"],
      },
    ],
    providers: [
      { provider_id: "openai", icon: null },
      { provider_id: "custom", icon: null },
    ],
  };
}

/** 按探针动作名定位交互入口。 */
function find_button(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (button === undefined) throw new Error(`缺少按钮：${label}`);
  return button;
}
