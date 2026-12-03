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
            provider: "openai",
            name: "模型 A",
            group: "llm_preset",
            agent_limits: { context_window: 128_000, max_output_tokens: 32_000 },
            thinking_level: "HIGH",
            available_thinking_levels: ["DEFAULT", "OFF", "HIGH"],
          },
          {
            id: "b",
            provider: "openai",
            name: "模型 B",
            group: "llm_preset",
            agent_limits: { context_window: 128_000, max_output_tokens: 32_000 },
            thinking_level: "DEFAULT",
            available_thinking_levels: ["DEFAULT"],
          },
        ],
        providers: [
          {
            provider_id: "openai",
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
    host.remove();
    vi.useRealTimers();
  });

  it("模型名称悬停无提示，失效选择下仍可点击恢复选择", async () => {
    controller.snapshot.model_selection.agent_batch_translation = "missing";
    expect((await open_models()).hasAttribute("aria-current")).toBe(false);
    vi.useFakeTimers();
    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "模型 B")!;
    const name = [...model.querySelectorAll<HTMLElement>("span")].find(
      (element) => element.textContent === "模型 B",
    )!;
    expect(model.querySelector("img")?.src).toBe("data:image/svg+xml;base64,dGVzdA==");
    expect(name.closest("[title]")).toBeNull();
    await act(async () => {
      name.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      name.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      vi.runAllTimers();
    });
    expect(document.querySelector('[role="tooltip"][data-open]')).toBeNull();
    await act(async () => name.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      model_id: "b",
    });
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("未单独指定翻译模型时展示主控模型并允许切回跟随主控", async () => {
    controller.snapshot.model_selection.agent_batch_translation = null;
    const sub_trigger = await open_menu();
    expect(sub_trigger.textContent).toContain("模型 A");
    await act(async () => sub_trigger.click());
    const follow = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-item"]')!;
    expect(follow.textContent).toBe("app.model.usage.follow");
    expect(follow.getAttribute("aria-current")).toBe("true");
    await act(async () => follow.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      model_id: null,
    });
  });

  it.each(["click", "Enter", " "])("等级菜单展开后仍可直接选模并关闭根菜单：%s", async (action) => {
    const category = await open_models();
    expect(category.getAttribute("aria-current")).toBe("true");
    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "模型 A")!;
    expect(model.getAttribute("aria-current")).toBe("true");
    await act(async () =>
      model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
    );
    expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull();
    expect(controller.select_model).not.toHaveBeenCalled();
    await act(async () => {
      model.focus();
      if (action === "click") model.click();
      else {
        model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: action }));
        model.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: action }));
      }
    });
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      model_id: "a",
    });
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  });

  it.each(["HIGH", "DEFAULT"] as const)(
    "等级 %s 一次提交模型与等级并关闭根菜单",
    async (selected_level) => {
      await open_models();
      const model = [
        ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
      ].find((item) => item.textContent === "模型 A")!;
      await act(async () =>
        model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
      );
      const level = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (item) => item.textContent === `app.model.thinking_level.${selected_level.toLowerCase()}`,
      )!;
      await act(async () => level.click());
      expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
        target: "agent_batch_translation",
        model_id: "a",
        thinking_level: selected_level,
      });
      expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    },
  );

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
    return document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')!;
  }

  async function open_models(): Promise<HTMLElement> {
    const trigger = await open_menu();
    await act(async () => trigger.click());
    const category = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "app.model.group.llm_preset")!;
    await act(async () => category.click());
    return category;
  }
});
