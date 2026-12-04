import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ProviderCatalogEntry } from "@domain/model";
import { create_model_entry_snapshot, create_provider_snapshot } from "../model-test-fixture";
import { ModelUsageSlots } from "./model-usage-slots";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

it("功能模型可恢复跟随，主控模型可通过 3 级供应商菜单切换", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const on_select = vi.fn();
  const catalog_providers = [
    {
      provider_id: "custom",
      provider_id_pi: "",
      name: "Custom",
      name_zh: "自定义供应商",
      order: 100,
      group: "llm_user",
      auth: "api_key",
      protocol: "openai-completions",
      urls: { "openai-completions": "https://api.example.test" },
      api_key: "no_key_required",
      model_id: "no_model_required",
      thinking: { level: "DEFAULT" },
      threshold: {
        input_token_limit: 768,
        output_token_limit: 0,
        concurrency_limit: 0,
        rpm_limit: 0,
      },
      icon: { data_url: "custom.svg", monochrome: false },
    },
  ] as readonly ProviderCatalogEntry[];

  const providers = [
    create_provider_snapshot({
      id: "prov-removed",
      name: "自定义供应商 A",
      provider: "removed",
      models: [
        create_model_entry_snapshot({
          id: "entry-1",
          model_id: "custom-model-a",
          available_thinking_levels: ["OFF", "HIGH"],
        }),
        create_model_entry_snapshot({
          id: "entry-2",
          model_id: "custom-model-b",
          available_thinking_levels: ["OFF", "HIGH"],
        }),
      ],
    }),
  ];

  try {
    await act(async () =>
      root.render(
        <ModelUsageSlots
          search_models={[]}
          providers={providers}
          catalog_providers={catalog_providers}
          selection={{
            agent: "entry-1",
            agent_batch_translation: "entry-1",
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
    expect(slot("agent_batch_translation").textContent).toContain("custom-model-a");
    expect(slot("agent").querySelector(".model-page__usage-clear")).toBeNull();

    await act(async () =>
      slot("agent_batch_translation")
        .querySelector<HTMLButtonElement>(".model-page__usage-clear")!
        .click(),
    );
    expect(on_select).toHaveBeenLastCalledWith({
      target: "agent_batch_translation",
      entry_id: null,
    });

    await act(async () =>
      slot("agent").querySelector<HTMLButtonElement>(".model-page__usage-trigger")!.click(),
    );
    const provider_trigger = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((el) => el.textContent === "自定义供应商 A")!;
    await act(async () => provider_trigger.click());
    const model_with_levels = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ].find((el) => el.textContent === "custom-model-b")!;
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
      entry_id: "entry-2",
      thinking_level: "HIGH",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
