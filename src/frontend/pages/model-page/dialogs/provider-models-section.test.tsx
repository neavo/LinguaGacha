import { act, type ComponentProps } from "react";
import type {
  DragDropManager,
  DragDropProvider,
  DragEndEvent,
  DragOverEvent,
  DragStartEvent,
} from "@dnd-kit/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { create_model_entry_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { ProviderModelsSection } from "./provider-models-section";

let drag_events: ComponentProps<typeof DragDropProvider> | undefined;
vi.mock("@dnd-kit/react", async (original) => {
  const actual = await original<typeof import("@dnd-kit/react")>();
  return {
    ...actual,
    DragDropProvider: (props: ComponentProps<typeof DragDropProvider>) => {
      drag_events = props;
      return <actual.DragDropProvider {...props} />;
    },
  };
});
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const open_row_edit_menu = async (index: number) => {
  const row = document.querySelectorAll<HTMLLIElement>(".model-page__provider-model-row")[index]!;
  const btn = [...row.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "model_page.action.edit",
  )!;
  await act(async () => btn.click());
};
const find_menu_item = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (i) => i.textContent === text,
  )!;

describe("ProviderModelsSection", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    drag_events = undefined;
  });

  async function render_section(
    overrides: Partial<ComponentProps<typeof ProviderModelsSection>> = {},
  ): Promise<void> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root!.render(
        <TooltipProvider>
          <ProviderModelsSection
            protocol="openai-completions"
            models={[create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" })]}
            model_selection={{
              agent: "",
              agent_batch_translation: null,
              agent_media: null,
              agent_search: "deepseek",
            }}
            readonly={false}
            test_disabled={false}
            onOpenInput={vi.fn()}
            onOpenFetch={vi.fn()}
            onReorderModels={vi.fn(async () => undefined)}
            onPatchModel={vi.fn(async () => true)}
            onTestModel={vi.fn()}
            onEditModel={vi.fn()}
            onDeleteModel={vi.fn()}
            {...overrides}
          />
        </TooltipProvider>,
      ),
    );
  }

  it("按协议收敛速度选项并保留 ACP 并发入口，编辑菜单正确分发动作", async () => {
    const model = create_model_entry_snapshot({
      id: "m-1",
      model_id: "gpt-4.1",
      thinking: { level: "OFF" },
      available_thinking_levels: ["OFF", "HIGH"],
      request: {
        speed_level: "FAST",
        extra_headers: {},
        extra_headers_custom_enable: false,
        extra_body: {},
        extra_body_custom_enable: false,
      },
      threshold: {
        input_token_limit: 768,
        output_token_limit: 0,
        concurrency_limit: 0,
        rpm_limit: 12,
      },
    });
    const onPatchModel = vi.fn(async () => true);
    const onEditModel = vi.fn();
    const onTestModel = vi.fn();
    const onDeleteModel = vi.fn();

    await render_section({
      protocol: "openai-completions",
      models: [model],
      onPatchModel,
      onEditModel,
      onTestModel,
      onDeleteModel,
    });
    const summary = document.querySelector<HTMLElement>(".model-page__provider-model-summary")!;
    expect(summary.textContent).toContain("model_page.fields.speed.default");
    expect(summary.textContent).toContain("model_page.fields.models.auto");
    expect(summary.textContent).toContain("12");

    await open_row_edit_menu(0);
    await act(async () =>
      find_menu_item("model_page.fields.speed.title").dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      ),
    );
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map(
        (i) => i.textContent,
      ),
    ).toEqual(["model_page.fields.speed.default"]);

    await act(async () =>
      find_menu_item("model_page.fields.thinking.title").dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      ),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
        .find((i) => i.textContent === "app.model.thinking_level.high")!
        .click(),
    );
    expect(onPatchModel).toHaveBeenCalledExactlyOnceWith("m-1", { thinking: { level: "HIGH" } });

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.advanced_settings").click());
    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.test_model").click());
    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.delete_model").click());
    expect(onEditModel).toHaveBeenCalledWith("advanced", "m-1");
    expect(onTestModel).toHaveBeenCalledExactlyOnceWith("m-1");
    expect(onDeleteModel).toHaveBeenCalledExactlyOnceWith("m-1");

    await render_section({ protocol: "antigravity-acp", models: [model], onEditModel });
    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.concurrency_limit").click());
    expect(onEditModel).toHaveBeenLastCalledWith("concurrency", "m-1");
  });

  it("仅标注显式用途槽，单模型禁用拖拽手柄、多模型拖拽提交新顺序", async () => {
    const m1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-5.6-luna" });
    const m2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-5.6-sol" });
    const onReorderModels = vi.fn(async () => undefined);

    await render_section({
      models: [m1],
      model_selection: {
        agent: "m-1",
        agent_batch_translation: null,
        agent_media: null,
        agent_search: "deepseek",
      },
      onReorderModels,
    });
    expect(
      document.querySelector<HTMLButtonElement>(".model-page__provider-model-handle")!.disabled,
    ).toBe(true);

    await render_section({
      models: [m1, m2],
      model_selection: {
        agent: "m-1",
        agent_batch_translation: "m-1",
        agent_media: "m-2",
        agent_search: "deepseek",
      },
      onReorderModels,
    });
    const rows = [...document.querySelectorAll<HTMLLIElement>(".model-page__provider-model-row")];
    expect(
      rows[0]!.querySelector<HTMLButtonElement>(".model-page__provider-model-handle")!.disabled,
    ).toBe(false);
    expect(
      [...rows[0]!.querySelectorAll<HTMLElement>(".model-page__provider-model-usage")].map(
        (el) => el.dataset["usage"],
      ),
    ).toEqual(["agent", "agent_batch_translation"]);

    const manager = { actions: { stop: vi.fn() } } as unknown as DragDropManager;
    await act(async () => {
      drag_events?.onDragStart?.(
        { operation: { source: { id: "m-1" } } } as unknown as DragStartEvent,
        manager,
      );
      drag_events?.onDragOver?.(
        { operation: { source: { id: "m-1" }, target: { id: "m-2" } } } as unknown as DragOverEvent,
        manager,
      );
      drag_events?.onDragEnd?.(
        {
          canceled: false,
          operation: { source: { id: "m-1" }, target: { id: "m-2" } },
        } as unknown as DragEndEvent,
        manager,
      );
    });
    expect(onReorderModels).toHaveBeenCalledExactlyOnceWith(["m-2", "m-1"]);
  });
});
