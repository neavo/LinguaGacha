import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import type { ModelSelectionController } from "./use-model-selection";
import { ModelSelectionMenu } from "./model-selection-menu";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("ModelSelectionMenu", () => {
  let host: HTMLDivElement;
  let root: Root;
  let controller: ModelSelectionController;

  beforeEach(() => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    controller = {
      snapshot: {
        search_models: [],
        model_selection: {
          agent: "a",
          agent_batch_translation: "a",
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
            thinking_level: "HIGH",
            available_thinking_levels: ["DEFAULT", "OFF", "HIGH"],
          },
          {
            id: "b",
            provider_id: "prov-1",
            provider_name: "OpenAI",
            model_id: "gpt-4.1-mini",
            agent_limits: { context_window: 128_000, max_output_tokens: 32_000 },
            thinking_level: "DEFAULT",
            available_thinking_levels: ["DEFAULT"],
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
    host.remove();
  });

  const sub_triggers = () => [
    ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
  ];

  async function open_menu(): Promise<HTMLElement> {
    await act(async () =>
      root.render(
        <AppDropdownMenu>
          <AppDropdownMenuTrigger>任务</AppDropdownMenuTrigger>
          <AppDropdownMenuContent>
            <ModelSelectionMenu controller={controller} />
          </AppDropdownMenuContent>
        </AppDropdownMenu>,
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    return sub_triggers()[0]!;
  }

  async function open_provider(): Promise<HTMLElement> {
    const trigger = await open_menu();
    await act(async () => trigger.click());
    const provider = sub_triggers().find((item) => item.textContent === "OpenAI")!;
    await act(async () => provider.click());
    return provider;
  }

  it("第 2 级直接点击选模并关闭根菜单，未单独指定时展示主控模型并支持跟随", async () => {
    controller.snapshot.model_selection.agent_batch_translation = "missing";
    const provider = await open_provider();
    expect(provider.hasAttribute("aria-current")).toBe(false);
    await act(async () =>
      sub_triggers()
        .find((item) => item.textContent === "gpt-4.1-mini")!
        .click(),
    );
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: "b",
    });
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

    controller.snapshot.model_selection.agent_batch_translation = null;
    vi.mocked(controller.select_model).mockClear();
    const trigger = await open_menu();
    expect(trigger.textContent).toContain("gpt-4.1");
    await act(async () => trigger.click());
    const follow = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-item"]')!;
    expect(follow.getAttribute("aria-current")).toBe("true");
    await act(async () => follow.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: null,
    });
  });

  it("展开思考等级子菜单后，仍可直接选模或选择特定等级并关闭根菜单", async () => {
    await open_provider();
    const model = sub_triggers().find((item) => item.textContent === "gpt-4.1")!;
    expect(model.getAttribute("aria-current")).toBe("true");
    await act(async () =>
      model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
    );
    const level = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent === "app.model.thinking_level.default",
    )!;
    await act(async () => level.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: "a",
      thinking_level: "DEFAULT",
    });
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

    // 展开后用 Enter 直接选模（不指定等级）。
    vi.mocked(controller.select_model).mockClear();
    await open_provider();
    const reopened = sub_triggers().find((item) => item.textContent === "gpt-4.1")!;
    await act(async () =>
      reopened.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
    );
    await act(async () => {
      reopened.focus();
      reopened.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    });
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: "a",
    });
  });
});
