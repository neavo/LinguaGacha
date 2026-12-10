import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create_model_entry_snapshot, create_provider_snapshot } from "../model-test-fixture";
import { ModelUsageSlots } from "./model-usage-slots";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("ModelUsageSlots", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  it("支持一键恢复跟随，传入 pending_slot_menu 时直出该供应商模型列表并提交选择", async () => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    const on_select = vi.fn();
    const base_props = {
      search_models: [
        { id: "deepseek" as const, name: "DeepSeek", icon: null, configured: true },
        { id: "exa" as const, name: "Exa", icon: null, configured: false },
      ],
      providers: [
        create_provider_snapshot({
          id: "prov-a",
          name: "多模供应商",
          models: [
            create_model_entry_snapshot({ id: "entry-1", model_id: "model-alpha" }),
            create_model_entry_snapshot({ id: "entry-2", model_id: "model-beta" }),
          ],
        }),
        create_provider_snapshot({
          id: "prov-b",
          name: "其他供应商",
          models: [create_model_entry_snapshot({ id: "entry-3", model_id: "model-gamma" })],
        }),
      ],
      resolve_icon: () => null,
      selection: {
        agent: "entry-1",
        agent_batch_translation: "entry-1",
        agent_search: "deepseek" as const,
        agent_media: null,
      },
      disabled: false,
      on_select,
      on_clear_pending_slot_menu: vi.fn(),
    };

    await act(async () => root!.render(<ModelUsageSlots {...base_props} />));
    const slot = (usage: string) =>
      container!.querySelector(`.model-page__usage-slot[data-usage="${usage}"]`)!;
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

    // 搜索槽支持一键清空为未设置；未设置时展示空态文案且隐藏清除按钮。
    await act(async () =>
      slot("agent_search").querySelector<HTMLButtonElement>(".model-page__usage-clear")!.click(),
    );
    expect(on_select).toHaveBeenLastCalledWith({ target: "agent_search", entry_id: null });
    await act(async () =>
      root!.render(
        <ModelUsageSlots
          {...base_props}
          selection={{ ...base_props.selection, agent_search: null }}
        />,
      ),
    );
    expect(slot("agent_search").textContent).toContain("app.model.usage.unset");
    expect(slot("agent_search").querySelector(".model-page__usage-clear")).toBeNull();

    await act(async () =>
      root!.render(
        <ModelUsageSlots
          {...base_props}
          pending_slot_menu={{ usage: "agent", provider_id: "prov-a" }}
        />,
      ),
    );
    const triggers = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ];
    expect(triggers.map((el) => el.textContent)).toEqual(["model-alpha", "model-beta"]);
    await act(async () => triggers[1]!.click());
    expect(on_select).toHaveBeenLastCalledWith({ target: "agent", entry_id: "entry-2" });
  });
});
