import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionController } from "@frontend/features/model-selection/use-model-selection";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentFunctionModelsDialog } from "./agent-function-models-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe("AgentFunctionModelsDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: ModelSelectionController;
  const on_agent_model_select = vi.fn();
  const on_close = vi.fn();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    on_agent_model_select.mockReset().mockReturnValue(false);
    on_close.mockReset();
    controller = {
      snapshot: {
        search_models: [
          { id: "deepseek", name: "DeepSeek", icon: null, configured: true },
          { id: "exa", name: "Exa", icon: null, configured: true },
        ],
        model_selection: {
          agent: "a",
          agent_batch_translation: null,
          agent_search: "deepseek" as const,
          agent_media: null,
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

  function trigger_for_usage(usage_title: string): HTMLButtonElement {
    const title = [...document.querySelectorAll("*")].find(
      (node) => node.childElementCount === 0 && node.textContent === usage_title,
    );
    const button = title?.closest('[data-slot="card"]')?.querySelector<HTMLButtonElement>("button");
    if (!button) throw new Error(`未找到用途按钮：${usage_title}`);
    return button;
  }

  it("搜索选择直接提交供应商，菜单关闭后保留功能模型弹窗", async () => {
    await render();
    const trigger = trigger_for_usage("app.model.usage.agent_search");
    expect(trigger.textContent).toBe("DeepSeek");
    await act(async () => trigger.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Exa",
    )!;
    await act(async () => option.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_search",
      entry_id: "exa",
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("翻译选择一次提交模型与等级", async () => {
    await render();
    const trigger = trigger_for_usage("app.model.usage.agent_batch_translation");
    await act(async () => trigger.click());
    expect(
      document.querySelector('[data-slot="dropdown-menu-item"]')?.getAttribute("aria-current"),
    ).toBe("true");
    await act(async () =>
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')!.click(),
    );
    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "gpt-4.1")!;
    await act(async () =>
      model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
    );
    const level = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent === "app.model.thinking_level.high",
    )!;
    await act(async () => level.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: "a",
      thinking_level: "HIGH",
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("弹窗中的音视频跟随即时提交，锁定后禁用选择并关闭菜单", async () => {
    controller.snapshot.model_selection.agent_media = "a";
    await render();
    const media_trigger = trigger_for_usage("app.model.usage.agent_media");
    const agent_trigger = trigger_for_usage("app.model.usage.agent");
    await act(async () => media_trigger.click());
    await act(async () =>
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-item"]')!.click(),
    );
    expect(controller.select_model).toHaveBeenCalledWith({ target: "agent_media", entry_id: null });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => agent_trigger.click());
    await render({ locked: true });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(agent_trigger.disabled).toBe(true);
    expect(media_trigger.disabled).toBe(true);
  });

  it("主控选择走会话回调，需确认时先关闭功能窗口", async () => {
    on_agent_model_select.mockReturnValue(true);
    await render();
    await act(async () => trigger_for_usage("app.model.usage.agent").click());
    await act(async () =>
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')!.click(),
    );
    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "gpt-4.1")!;
    await act(async () => model.click());
    expect(on_agent_model_select).toHaveBeenCalledWith({ entry_id: "a" });
    expect(on_close).toHaveBeenCalledOnce();
    expect(controller.select_model).not.toHaveBeenCalled();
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
});
