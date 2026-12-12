import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionController } from "@frontend/features/model-selection/use-model-selection";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentComposerModelControls } from "./agent-composer-model-controls";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("AgentComposerModelControls", () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: ModelSelectionController;

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    controller = {
      snapshot: {
        search_models: [{ id: "deepseek", name: "DeepSeek", icon: null, configured: true }],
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

  async function render(
    overrides: Partial<React.ComponentProps<typeof AgentComposerModelControls>> = {},
  ): Promise<void> {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AgentComposerModelControls
            controller={controller}
            context_tokens={null}
            usage={{ input: 3_340, output: 500, cacheRead: 9_000, cacheWrite: 0 }}
            on_agent_model_select={vi.fn()}
            {...overrides}
          />
        </TooltipProvider>,
      ),
    );
  }

  const main_btn = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label^="app.model.selection.label"]')!;
  const fn_btn = () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "agent_page.function_models.title",
    )!;

  it("功能提示汇总各角色配置并在点击打开弹窗时关闭提示", async () => {
    controller.snapshot.models.push({
      ...controller.snapshot.models[0]!,
      id: "c",
      model_id: "gemini-media",
    });
    controller.snapshot.model_selection.agent_media = "c";
    await render();

    await act(async () => fn_btn().dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tip = document.querySelector(".agent-function-models__tooltip")!;
    expect(tip.textContent).toContain("DeepSeek");
    expect(tip.textContent).toContain("app.model.usage.follow");
    expect(tip.textContent).toContain("OpenAI · gpt-4.1 · app.model.thinking_level.off");
    expect(tip.textContent).toContain("OpenAI · gemini-media · app.model.thinking_level.off");

    controller.snapshot.model_selection.agent_search = null;
    await render();
    expect(document.querySelector(".agent-function-models__tooltip")!.textContent).toContain(
      "app.model.usage.unset",
    );

    await act(async () => fn_btn().click());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("主控提示展示统计、命中率、上下文预警及零值回退，锁定时关闭菜单", async () => {
    await render({ context_tokens: 100_000 });
    await act(async () => main_btn().dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tip = document.querySelector('[role="tooltip"]')?.textContent ?? "";
    expect(tip).toContain("12.34K");
    expect(tip).toContain("72.93%");
    expect(tip).toContain("agent_page.context_usage_warning");
    expect(tip).toContain("100K/128K");

    const model = controller.snapshot.models[0]!;
    model.agent_limits = { ...model.agent_limits, context_window: 256_000 };
    await render({ context_tokens: 100_000 });
    expect(main_btn().textContent).toContain("39.1%");
    const updated = document.querySelector('[role="tooltip"]')?.textContent ?? "";
    expect(updated).not.toContain("agent_page.context_usage_warning");

    controller.snapshot.models = [];
    await render({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("0K/0K");

    await act(async () => main_btn().click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await render({ locked: true });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("主控使用会话独立模型与思考等级时，不污染指向同一模型的全局子用途展示", async () => {
    controller.snapshot.model_selection.agent_media = "a";
    controller.agent_thinking_level = "HIGH";
    await render();

    expect(main_btn().textContent).toContain("app.model.thinking_level.high");
    await act(async () => fn_btn().dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tip = document.querySelector(".agent-function-models__tooltip")!;
    expect(tip.textContent).toContain("OpenAI · gpt-4.1 · app.model.thinking_level.high");
    expect(tip.textContent).toContain("OpenAI · gpt-4.1 · app.model.thinking_level.off");
  });
});
