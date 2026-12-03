import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { create_model_snapshot } from "../model-test-fixture";
import { ModelUsageSlots } from "./model-usage-slots";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

it("功能模型可恢复跟随，主控模型只能通过分组菜单切换", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const on_select = vi.fn();
  try {
    await act(async () =>
      root.render(
        <ModelUsageSlots
          search_models={[]}
          models={[
            create_model_snapshot({ id: "custom-1", name: "自定义翻译", provider: "removed" }),
          ]}
          providers={[
            { provider_id: "custom", icon: { data_url: "custom.svg", monochrome: false } },
          ]}
          selection={{
            agent: "main",
            agent_batch_translation: "custom-1",
            agent_search: "deepseek" as const,
            agent_media: null,
          }}
          disabled={false}
          on_select={on_select}
        />,
      ),
    );
    const slot = (usage: string) =>
      container.querySelector(`.model-page__usage-slot[data-usage="${usage}"]`)!;
    expect(slot("agent_batch_translation").querySelector("img")?.getAttribute("src")).toBe(
      "custom.svg",
    );
    expect(slot("agent").querySelector(".model-page__usage-clear")).toBeNull();

    await act(async () =>
      slot("agent_batch_translation")
        .querySelector<HTMLButtonElement>(".model-page__usage-clear")!
        .click(),
    );
    expect(on_select).toHaveBeenLastCalledWith({
      target: "agent_batch_translation",
      model_id: null,
    });

    await act(async () =>
      slot("agent").querySelector<HTMLButtonElement>(".model-page__usage-trigger")!.click(),
    );
    const custom_group = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((el) => el.textContent === "app.model.group.llm_user")!;
    await act(async () => custom_group.click());
    const model_with_levels = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((el) => el.textContent === "自定义翻译")!;
    await act(async () =>
      model_with_levels.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      ),
    );
    const high = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent === "app.model.thinking_level.high",
    )!;
    await act(async () => high.click());
    expect(on_select).toHaveBeenLastCalledWith({
      target: "agent",
      model_id: "custom-1",
      thinking_level: "HIGH",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
