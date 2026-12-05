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

  it("功能用途槽支持一键恢复跟随，拖入多模型供应商时自动直出该供应商模型列表", async () => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    const on_select = vi.fn();
    const on_clear_pending = vi.fn();
    const providers = [
      create_provider_snapshot({
        id: "antigravity",
        group: "llm_preset",
        provider: "antigravity",
        auth: "agyacp",
        protocol: "antigravity-acp",
        name: "Antigravity",
        models: [create_model_entry_snapshot({ id: "agy-1", model_id: "gemini-4-hydrogen" })],
      }),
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
    ];
    const base_props = {
      search_models: [],
      providers,
      resolve_icon: () => null,
      selection: {
        agent: "entry-1",
        agent_batch_translation: "entry-1",
        agent_search: "deepseek" as const,
        agent_media: null,
      },
      disabled: false,
      on_select,
      on_clear_pending_slot_menu: on_clear_pending,
    };

    await act(async () => root!.render(<ModelUsageSlots {...base_props} />));
    const slot = (usage: string) =>
      container!.querySelector(`.model-page__usage-slot[data-usage="${usage}"]`)!;
    expect(slot("agent").querySelector(".model-page__usage-clear")).toBeNull();

    // 暂下架的 Antigravity 不出现在用途槽选模菜单中
    const agent_trigger = slot("agent").querySelector<HTMLButtonElement>(
      ".model-page__usage-trigger",
    )!;
    await act(async () => agent_trigger.click());
    expect(document.querySelector('[role="menu"][data-open]')?.textContent).not.toContain(
      "Antigravity",
    );
    await act(async () => agent_trigger.click());

    // 已指定的功能用途槽点击清除按钮恢复跟随主控
    await act(async () =>
      slot("agent_batch_translation")
        .querySelector<HTMLButtonElement>(".model-page__usage-clear")!
        .click(),
    );
    expect(on_select).toHaveBeenLastCalledWith({
      target: "agent_batch_translation",
      entry_id: null,
    });

    // 传入 pending_slot_menu 后自动展开该目标槽，仅露出目标供应商的模型列表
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
