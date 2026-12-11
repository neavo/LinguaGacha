import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionController } from "@frontend/features/model-selection/use-model-selection";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentFunctionModelsDialog } from "./agent-function-models-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("AgentFunctionModelsDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: ModelSelectionController;
  const on_agent_model_select = vi.fn();
  const on_close = vi.fn();

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    on_agent_model_select.mockReset().mockReturnValue(false);
    on_close.mockReset();
    controller = {
      snapshot: {
        search_models: [
          { id: "deepseek", name: "DeepSeek", icon: null, configured: true },
          { id: "exa", name: "Exa", icon: null, configured: true },
          { id: "tavily", name: "Tavily", icon: null, configured: false },
        ],
        model_selection: {
          agent: "a",
          agent_batch_translation: null,
          agent_search: "deepseek" as const,
          agent_media: "a",
        },
        models: [
          {
            id: "a",
            provider_id: "prov-1",
            provider_name: "OpenAI",
            model_id: "gpt-4.1",
            agent_limits: { context_window: 128_000, max_output_tokens: 32_000 },
            thinking_level: "OFF",
            available_thinking_levels: ["OFF", "HIGH"],
          },
        ],
        providers: [{ id: "prov-1", group: "llm_preset", name: "OpenAI", icon: null }],
      },
      loading: false,
      updating: false,
      select_model: vi.fn(async () => undefined),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(
    overrides: Partial<React.ComponentProps<typeof AgentFunctionModelsDialog>> = {},
  ): Promise<void> {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AgentFunctionModelsDialog
            open
            controller={controller}
            locked={false}
            on_close={on_close}
            on_agent_model_select={on_agent_model_select}
            {...overrides}
          />
        </TooltipProvider>,
      ),
    );
  }

  function trigger_for(title: string): HTMLButtonElement {
    const node = [...document.querySelectorAll("*")].find(
      (n) => n.childElementCount === 0 && n.textContent === title,
    );
    return node!.closest('[data-slot="card"]')!.querySelector<HTMLButtonElement>("button")!;
  }

  it("搜索、批量翻译（含思考等级）与音视频跟随各自即时提交并收起菜单", async () => {
    await render();

    // 搜索模型切换：未配置项禁用，已配置项可切换，支持显式切回未设置。
    await act(async () => trigger_for("app.model.usage.agent_search").click());
    const search_items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(
      search_items.find((i) => i.textContent === "Tavily")?.getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => search_items.find((i) => i.textContent === "Exa")!.click());
    expect(controller.select_model).toHaveBeenCalledWith({
      target: "agent_search",
      entry_id: "exa",
    });
    await act(async () => trigger_for("app.model.usage.agent_search").click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((i) => i.textContent === "app.model.usage.unset")!
        .click(),
    );
    expect(controller.select_model).toHaveBeenCalledWith({
      target: "agent_search",
      entry_id: null,
    });

    // 批量翻译选模型+思考等级
    await act(async () => trigger_for("app.model.usage.agent_batch_translation").click());
    await act(async () =>
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')!.click(),
    );
    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((i) => i.textContent === "gpt-4.1")!;
    await act(async () =>
      model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
        .find((i) => i.textContent === "app.model.thinking_level.high")!
        .click(),
    );
    expect(controller.select_model).toHaveBeenCalledWith({
      target: "agent_batch_translation",
      entry_id: "a",
      thinking_level: "HIGH",
    });

    // 音视频恢复跟随
    await act(async () => trigger_for("app.model.usage.agent_media").click());
    await act(async () =>
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-item"]')!.click(),
    );
    expect(controller.select_model).toHaveBeenCalledWith({ target: "agent_media", entry_id: null });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("主控模型走会话确认回调并先关闭弹窗，独立思考等级不污染同模型子槽，锁定态禁用入口", async () => {
    on_agent_model_select.mockReturnValue(true);
    controller.agent_thinking_level = "HIGH";
    await render();

    const agent_btn = trigger_for("app.model.usage.agent");
    expect(agent_btn.textContent).toContain("app.model.thinking_level.high");
    expect(trigger_for("app.model.usage.agent_media").textContent).toContain(
      "app.model.thinking_level.off",
    );
    await act(async () => agent_btn.click());
    await act(async () =>
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')]
        .find((i) => i.textContent === "gpt-4.1")!
        .click(),
    );
    expect(on_agent_model_select).toHaveBeenCalledWith({ entry_id: "a" });
    expect(on_close).toHaveBeenCalledOnce();
    expect(controller.select_model).not.toHaveBeenCalled();

    await act(async () => agent_btn.click());
    await render({ locked: true });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(agent_btn.disabled).toBe(true);
  });
});
