import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import {
  create_model_entry_snapshot,
  create_provider_snapshot,
} from "@frontend/pages/model-page/model-test-fixture";
import { ProviderSettingsDialog } from "./provider-settings-dialog";

const { api_fetch_mock, push_toast_mock } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_toast_mock: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api_fetch_mock }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_toast: push_toast_mock,
  push_error_toast: push_toast_mock,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/widgets/app-alert-dialog", () => ({
  AppConfirmDialog: (props: { open: boolean; onConfirm: () => void }) =>
    props.open ? (
      <div role="alertdialog">
        <button type="button" data-confirm="true" onClick={props.onConfirm}>
          confirm
        </button>
      </div>
    ) : null,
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
const set_input = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("ProviderSettingsDialog", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    api_fetch_mock.mockReset();
    push_toast_mock.mockReset();
  });

  async function render_dialog(
    props: Partial<Parameters<typeof ProviderSettingsDialog>[0]> & {
      provider: Parameters<typeof ProviderSettingsDialog>[0]["provider"];
    },
  ): Promise<void> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root!.render(
        <TooltipProvider>
          <ProviderSettingsDialog
            model_selection={{
              agent: "",
              agent_batch_translation: null,
              agent_media: null,
              agent_search: "deepseek",
            }}
            readonly={false}
            test_disabled={false}
            onPatchProvider={vi.fn(async () => true)}
            onAddModels={vi.fn(async () => true)}
            onPatchModel={vi.fn(async () => true)}
            onDeleteModel={vi.fn(async () => true)}
            onReorderModels={vi.fn(async () => undefined)}
            onTestModel={vi.fn()}
            onBeforeFetch={vi.fn(async () => undefined)}
            onAgentLimitsAdjusted={vi.fn()}
            onClose={vi.fn()}
            {...props}
          />
        </TooltipProvider>,
      ),
    );
  }

  it("列表选模前先冲刷在途保存队列；仅剩 1 个模型删除弹警告，多模型确认后提交", async () => {
    const order: string[] = [];
    const onDeleteModel = vi.fn(async () => true);
    api_fetch_mock.mockImplementation(async () => {
      order.push("fetch");
      return { models: [{ id: "gpt-4.1-mini", name: "gpt-4.1-mini" }] };
    });

    const m1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" });
    const m2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-4.1-mini" });
    await render_dialog({
      provider: create_provider_snapshot({ models: [m1] }),
      onBeforeFetch: vi.fn(async () => void order.push("flush")),
      onDeleteModel,
    });
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>("button")]
        .find((b) => b.textContent === "app.action.add")!
        .click(),
    );
    await act(async () => find_menu_item("model_page.action.add_from_list").click());
    expect(order).toEqual(["flush", "fetch"]);

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.delete_model").click());
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.delete_last_model",
    );
    expect(onDeleteModel).not.toHaveBeenCalled();

    await render_dialog({
      provider: create_provider_snapshot({ models: [m1, m2] }),
      onDeleteModel,
    });
    await open_row_edit_menu(1);
    await act(async () => find_menu_item("model_page.action.delete_model").click());
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[data-confirm="true"]')!.click(),
    );
    expect(onDeleteModel).toHaveBeenCalledExactlyOnceWith("m-2");
  });

  it("校验模型重名与接口地址空白并提交规范值，非 key 预置供应商统一禁用基础字段", async () => {
    const onPatchProvider = vi.fn(async () => true);
    const onPatchModel = vi.fn(async () => true);
    await render_dialog({
      provider: create_provider_snapshot({
        api_url: "https://api.openai.com/v1",
        models: [
          create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" }),
          create_model_entry_snapshot({ id: "m-2", model_id: "gpt-4.1-mini" }),
        ],
      }),
      onPatchProvider,
      onPatchModel,
    });

    const url = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.api_url.placeholder"]',
    )!;
    await set_input(url, "   ");
    await act(async () => url.blur());
    expect(onPatchProvider).not.toHaveBeenCalled();
    expect(url.getAttribute("aria-invalid")).toBe("true");
    await set_input(url, " https://proxy.example/v1 ");
    await act(async () =>
      url.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onPatchProvider).toHaveBeenCalledExactlyOnceWith({
      api_url: "https://proxy.example/v1",
    });

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.fields.model_id.title").click());
    const id_input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.model_id.placeholder"]',
    )!;
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("app.action.confirm"),
    )!;
    await set_input(id_input, "gpt-4.1-mini");
    await act(async () => confirm.click());
    expect(onPatchModel).not.toHaveBeenCalled();
    expect(id_input.getAttribute("aria-invalid")).toBe("true");
    await set_input(id_input, "gpt-5");
    await act(async () => confirm.click());
    expect(onPatchModel).toHaveBeenCalledExactlyOnceWith("m-1", { model_id: "gpt-5" });

    await render_dialog({
      provider: create_provider_snapshot({
        id: "antigravity",
        group: "llm_preset",
        provider: "antigravity",
        auth: "agyacp",
        protocol: "antigravity-acp",
      }),
    });
    for (const sel of [
      'input[placeholder="model_page.fields.name.placeholder"]',
      'input[placeholder="model_page.fields.api_url.placeholder"]',
      'input[placeholder="model_page.fields.api_key.placeholder"]',
      'button[data-slot="select-trigger"]',
    ]) {
      expect(document.querySelector<HTMLInputElement | HTMLButtonElement>(sel)!.disabled).toBe(
        true,
      );
    }
  });
});
