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

import { TooltipProvider } from "@frontend/shadcn/tooltip";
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

/** 点击指定模型行的编辑菜单触发按钮。 */
async function open_row_edit_menu(row_index: number): Promise<void> {
  const rows = [...document.querySelectorAll<HTMLLIElement>(".model-page__provider-model-row")];
  const edit_button = [...rows[row_index]!.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent === "model_page.action.edit",
  )!;
  await act(async () => edit_button.click());
}

/** 按文本查找当前展开菜单中的菜单项。 */
function find_menu_item(text: string): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent === text,
  )!;
}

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
      container = document.createElement("div");
      document.body.append(container);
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

  it("按协议收敛速度选项与受管并发入口，编辑菜单正确分发动作", async () => {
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

    // 非支持速度协议回退为默认展示，限流 0 显示自动、非 0 显示原值
    const summary = document.querySelector<HTMLElement>(".model-page__provider-model-summary")!;
    expect(summary.textContent).toContain("model_page.fields.speed.default");
    expect(summary.textContent).toContain("model_page.fields.models.auto");
    expect(summary.textContent).toContain("12");

    // 速度等级菜单项保留不禁用，悬停/聚焦展示描述且展开后仅含 DEFAULT 一项
    await open_row_edit_menu(0);
    const model_id_item = find_menu_item("model_page.fields.model_id.title");
    await act(async () =>
      model_id_item.dispatchEvent(new FocusEvent("focusin", { bubbles: true })),
    );
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "model_page.fields.model_id.description",
    );

    const speed_trigger = find_menu_item("model_page.fields.speed.title");
    expect(speed_trigger.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () =>
      speed_trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })),
    );
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "model_page.fields.speed.description",
    );
    await act(async () =>
      speed_trigger.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      ),
    );
    const speed_radios = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(speed_radios.map((item) => item.textContent)).toEqual([
      "model_page.fields.speed.default",
    ]);

    // 切换思考等级触发补丁，编辑/测试/删除分别路由到对应回调
    const thinking_trigger = find_menu_item("model_page.fields.thinking.title");
    await act(async () =>
      thinking_trigger.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      ),
    );
    const high_radio = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent === "app.model.thinking_level.high",
    )!;
    await act(async () => high_radio.click());
    expect(onPatchModel).toHaveBeenCalledExactlyOnceWith("m-1", { thinking: { level: "HIGH" } });

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.advanced_settings").click());
    expect(onEditModel).toHaveBeenCalledExactlyOnceWith("advanced", "m-1");

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.test_model").click());
    expect(onTestModel).toHaveBeenCalledExactlyOnceWith("m-1");

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.delete_model").click());
    expect(onDeleteModel).toHaveBeenCalledExactlyOnceWith("m-1");

    // ACP 协议由应用自动托管并发与 RPM，编辑菜单隐藏「并发限制」入口。
    await render_section({ protocol: "antigravity-acp", models: [model] });
    await open_row_edit_menu(0);
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some(
        (item) => item.textContent === "model_page.action.concurrency_limit",
      ),
    ).toBe(false);
  });

  it("仅标注显式绑定的用途槽，单模型禁用拖拽手柄、多模型拖拽提交新顺序", async () => {
    const model_1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-5.6-luna" });
    const model_2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-5.6-sol" });
    const onReorderModels = vi.fn(async () => undefined);

    await render_section({
      models: [model_1],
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
    expect(
      [...document.querySelectorAll<HTMLElement>(".model-page__provider-model-usage")].map(
        (el) => el.dataset["usage"],
      ),
    ).toEqual(["agent"]);

    await render_section({
      models: [model_1, model_2],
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
