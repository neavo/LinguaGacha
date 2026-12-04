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
          {
            id: "c",
            provider_id: "prov-user",
            provider_name: "DeepSeek",
            model_id: "deepseek-chat",
            agent_limits: { context_window: 128_000, max_output_tokens: 32_000 },
            thinking_level: "DEFAULT",
            available_thinking_levels: ["DEFAULT"],
          },
        ],
        providers: [
          {
            id: "prov-1",
            group: "llm_preset",
            name: "OpenAI",
            icon: { data_url: "data:image/svg+xml;base64,dGVzdA==", monochrome: false },
          },
          {
            id: "prov-user",
            group: "llm_user",
            name: "DeepSeek",
            icon: null,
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
  });

  it("3 级选模菜单以分组标题分隔供应商且组间无分隔线，第 2 级展示 model_id，点击直选并关闭根菜单", async () => {
    controller.snapshot.model_selection.agent_batch_translation = "missing";
    const provider_trigger = await open_provider_models();
    expect(provider_trigger.hasAttribute("aria-current")).toBe(false);
    expect(provider_trigger.querySelector("img")?.src).toBe(
      controller.snapshot.providers[0]!.icon!.data_url,
    );
    const labels = [...document.querySelectorAll('[data-slot="dropdown-menu-label"]')].map(
      (node) => node.textContent,
    );
    expect(labels).toEqual(["app.model.group.llm_preset", "app.model.group.llm_user"]);
    // 仅「跟随主控」下方存在 1 条分隔线，预设与我的供应商分组之间不额外插分隔线。
    expect(document.querySelectorAll('[data-slot="dropdown-menu-separator"]')).toHaveLength(1);

    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "gpt-4.1-mini")!;
    await act(async () => model.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: "b",
    });
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("未单独指定翻译模型时展示主控模型 model_id 并允许切回跟随主控", async () => {
    controller.snapshot.model_selection.agent_batch_translation = null;
    const sub_trigger = await open_menu();
    expect(sub_trigger.textContent).toContain("gpt-4.1");
    await act(async () => sub_trigger.click());
    const follow = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-item"]')!;
    expect(follow.textContent).toBe("app.model.usage.follow");
    expect(follow.getAttribute("aria-current")).toBe("true");
    await act(async () => follow.click());
    expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
      target: "agent_batch_translation",
      entry_id: null,
    });
  });

  it.each(["click", "Enter", " "])("等级菜单展开后仍可直接选模并关闭根菜单：%s", async (action) => {
    const provider_trigger = await open_provider_models();
    expect(provider_trigger.getAttribute("aria-current")).toBe("true");
    const model = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "gpt-4.1")!;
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
      entry_id: "a",
    });
    expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  });

  it.each(["HIGH", "DEFAULT"] as const)(
    "等级 %s 一次提交模型与等级并关闭根菜单",
    async (selected_level) => {
      await open_provider_models();
      const model = [
        ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
      ].find((item) => item.textContent === "gpt-4.1")!;
      await act(async () =>
        model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
      );
      const level = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (item) => item.textContent === `app.model.thinking_level.${selected_level.toLowerCase()}`,
      )!;
      await act(async () => level.click());
      expect(controller.select_model).toHaveBeenCalledExactlyOnceWith({
        target: "agent_batch_translation",
        entry_id: "a",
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

  async function open_provider_models(): Promise<HTMLElement> {
    const trigger = await open_menu();
    await act(async () => trigger.click());
    const provider_trigger = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((item) => item.textContent === "OpenAI")!;
    await act(async () => provider_trigger.click());
    return provider_trigger;
  }
});
