import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionController } from "@frontend/features/model-selection/use-model-selection";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import { AgentComposerModelControls } from "./agent-composer-model-controls";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe("AgentComposerModelControls", () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: ModelSelectionController;
  const on_agent_model_select = vi.fn();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    on_agent_model_select.mockClear();
    controller = {
      snapshot: {
        search_models: [{ id: "deepseek", name: "DeepSeek", icon: null }],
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
        providers: [
          {
            id: "prov-1",
            group: "llm_preset",
            name: "OpenAI",
            icon: { data_url: "data:image/svg+xml;base64,dGVzdA==", monochrome: false },
          },
        ],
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

  it("功能提示展示供应商与 model_id 消歧，跟随项保留简短说明", async () => {
    controller.snapshot.models.push({
      ...controller.snapshot.models[0]!,
      id: "c",
      model_id: "gemini-media",
    });
    controller.snapshot.model_selection.agent_media = "c";
    await render();
    expect(main_trigger().querySelector("img")?.src).toBe(
      controller.snapshot.providers[0]!.icon!.data_url,
    );
    const trigger = functions_trigger();
    await act(async () => trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tooltip = document.querySelector(".agent-function-models__tooltip")!;
    const read_tooltip_map = () => {
      const entries = new Map<string, string>();
      for (let i = 0; i + 1 < tooltip.children.length; i += 2) {
        entries.set(
          tooltip.children[i]!.textContent ?? "",
          tooltip.children[i + 1]!.textContent ?? "",
        );
      }
      return entries;
    };
    const first_map = read_tooltip_map();
    expect(first_map.get("app.model.usage.agent_search")).toBe("DeepSeek");
    expect(first_map.get("app.model.usage.agent_batch_translation")).toBe("app.model.usage.follow");
    expect(first_map.get("app.model.usage.agent")).toBe("OpenAI · gpt-4.1");
    expect(first_map.get("app.model.usage.agent_media")).toBe("OpenAI · gemini-media");
    controller.snapshot.models[0]!.model_id = "gpt-5";
    await render();
    const updated_map = read_tooltip_map();
    expect(updated_map.get("app.model.usage.agent_batch_translation")).toBe(
      "app.model.usage.follow",
    );
    expect(updated_map.get("app.model.usage.agent")).toBe("OpenAI · gpt-5");
    await act(async () => trigger.click());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("提示显示所属供应商消歧、累计统计与当前会话容量", async () => {
    await render({
      context_tokens: 100_000,
      context_limits: { context_window: 128_000, max_output_tokens: 16_000 },
    });
    const main = main_trigger();
    await act(async () => main.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("OpenAI · gpt-4.1");
    expect(tooltip?.textContent).toContain("agent_page.usage.input12.34K");
    expect(tooltip?.textContent).toContain("agent_page.usage.output500");
    expect(tooltip?.textContent).toContain("agent_page.usage.cache_hit_rate72.93%");
    expect(tooltip?.textContent).toContain("agent_page.context_usage_warning100K/128K");
  });

  it("无用量和无模型容量时显示零值", async () => {
    await render({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const main = main_trigger();
    expect(main.textContent).toContain("0.0%");
    await act(async () => main.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("agent_page.usage.cache_hit_rate0.00%");
    expect(tooltip?.textContent).toContain("agent_page.usage.context_window0K/128K");

    controller.snapshot.models = [];
    await render({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
      "agent_page.usage.context_window0K/0K",
    );
  });

  it("锁定时关闭菜单", async () => {
    await render();
    await act(async () => main_trigger().click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await render({ locked: true });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  async function render(
    overrides: Partial<React.ComponentProps<typeof AgentComposerModelControls>> = {},
  ): Promise<void> {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AgentComposerModelControls
            controller={controller}
            context_tokens={null}
            context_limits={null}
            usage={{ input: 3_340, output: 500, cacheRead: 9_000, cacheWrite: 0 }}
            on_agent_model_select={on_agent_model_select}
            {...overrides}
          />
        </TooltipProvider>,
      ),
    );
  }

  function main_trigger(): HTMLButtonElement {
    return container.querySelector<HTMLButtonElement>(
      'button[aria-label^="app.model.selection.label"]',
    )!;
  }

  function functions_trigger(): HTMLButtonElement {
    return [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "agent_page.function_models.title",
    )!;
  }
});
