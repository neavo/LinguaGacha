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
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
}));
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
      container = document.createElement("div");
      document.body.append(container);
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

  it("列表选择模型前先冲刷在途自动保存队列，再拉取远端列表", async () => {
    const order: string[] = [];
    const onBeforeFetch = vi.fn(async () => {
      order.push("flush");
    });
    api_fetch_mock.mockImplementation(async () => {
      order.push("fetch");
      return { models: [{ id: "gpt-4.1-mini", name: "gpt-4.1-mini" }] };
    });

    await render_dialog({ provider: create_provider_snapshot(), onBeforeFetch });

    const add_button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "app.action.add",
    )!;
    await act(async () => add_button.click());
    await act(async () => find_menu_item("model_page.action.add_from_list").click());
    expect(order).toEqual(["flush", "fetch"]);
  });

  it("模型标识小弹窗拦截同供应商重名并提交合法改名", async () => {
    const model_1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" });
    const model_2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-4.1-mini" });
    const onPatchModel = vi.fn(async () => true);

    await render_dialog({
      provider: create_provider_snapshot({ models: [model_1, model_2] }),
      onPatchModel,
    });

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.fields.model_id.title").click());
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.model_id.placeholder"]',
    )!;
    expect(input.value).toBe("gpt-4.1");

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const confirm_button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("app.action.confirm"),
    )!;
    await act(async () => {
      setter.call(input, "gpt-4.1-mini");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => confirm_button.click());
    expect(onPatchModel).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await act(async () => {
      setter.call(input, "gpt-5");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => confirm_button.click());
    expect(onPatchModel).toHaveBeenCalledExactlyOnceWith("m-1", { model_id: "gpt-5" });
  });

  it("仅剩 1 个模型时删除弹警告，多模型删除需经确认后提交", async () => {
    const model_1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" });
    const model_2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-4.1-mini" });
    const onDeleteModel = vi.fn(async () => true);

    await render_dialog({
      provider: create_provider_snapshot({ models: [model_1] }),
      onDeleteModel,
    });

    await open_row_edit_menu(0);
    await act(async () => find_menu_item("model_page.action.delete_model").click());
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.delete_last_model",
    );
    expect(onDeleteModel).not.toHaveBeenCalled();

    await render_dialog({
      provider: create_provider_snapshot({ models: [model_1, model_2] }),
      onDeleteModel,
    });

    await open_row_edit_menu(1);
    await act(async () => find_menu_item("model_page.action.delete_model").click());
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[data-confirm="true"]')!.click(),
    );
    expect(onDeleteModel).toHaveBeenCalledExactlyOnceWith("m-2");
  });

  it("接口地址输入框拦截空白提交并在恢复非空后正常提交", async () => {
    const onPatchProvider = vi.fn(async () => true);
    await render_dialog({
      provider: create_provider_snapshot({ api_url: "https://api.openai.com/v1" }),
      onPatchProvider,
    });
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.api_url.placeholder"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    await act(async () => {
      input.focus();
      setter.call(input, "   ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.blur());
    expect(onPatchProvider).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await act(async () => {
      input.focus();
      setter.call(input, " https://proxy.example/v1 ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onPatchProvider).toHaveBeenCalledExactlyOnceWith({
      api_url: "https://proxy.example/v1",
    });
  });

  it("预置非 key 供应商显式展示名称、协议、接口地址与接口密钥并统一置为禁用态", async () => {
    await render_dialog({
      provider: create_provider_snapshot({
        id: "antigravity",
        group: "llm_preset",
        provider: "antigravity",
        name: "Antigravity",
        auth: "agyacp",
        protocol: "antigravity-acp",
        api_url: "no_url_required",
        api_key: "no_key_required",
      }),
    });

    const name_input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.name.placeholder"]',
    )!;
    const url_input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.api_url.placeholder"]',
    )!;
    const key_input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.api_key.placeholder"]',
    )!;
    const protocol_trigger = document.querySelector<HTMLButtonElement>(
      'button[data-slot="select-trigger"]',
    )!;

    expect(name_input.disabled).toBe(true);
    expect(protocol_trigger.disabled).toBe(true);
    expect(url_input.disabled).toBe(true);
    expect(key_input.disabled).toBe(true);
  });
});
