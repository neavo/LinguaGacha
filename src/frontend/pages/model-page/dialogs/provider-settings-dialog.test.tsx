import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@frontend/shadcn/tooltip";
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
  AppConfirmDialog: (props: {
    open: boolean;
    description: string;
    onConfirm: () => void;
    onClose: () => void;
  }) =>
    props.open ? (
      <div role="alertdialog">
        <span>{props.description}</span>
        <button type="button" data-confirm="true" onClick={props.onConfirm}>
          confirm
        </button>
      </div>
    ) : null,
}));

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
            readonly={false}
            test_disabled={false}
            onPatchProvider={vi.fn(async () => true)}
            onAddModels={vi.fn(async () => true)}
            onPatchModel={vi.fn(async () => true)}
            onDeleteModel={vi.fn(async () => true)}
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

  it("extra_headers 默认折叠、模型条目展示纯值摘要与双列 Tooltip，且点获取前先冲刷写队列", async () => {
    const provider = create_provider_snapshot({
      id: "prov-1",
      name: "OpenAI Proxy",
      protocol: "openai-completions",
      extra_headers_custom_enable: false,
      models: [
        create_model_entry_snapshot({
          id: "m-1",
          model_id: "gpt-4.1",
          thinking: { level: "HIGH" },
          request: { speed_level: "FAST", extra_body: {}, extra_body_custom_enable: false },
          threshold: {
            input_token_limit: 768,
            output_token_limit: 0,
            concurrency_limit: 0,
            rpm_limit: 0,
          },
        }),
      ],
    });
    const order: string[] = [];
    const onBeforeFetch = vi.fn(async () => {
      order.push("flush");
    });
    api_fetch_mock.mockImplementation(async () => {
      order.push("fetch");
      return {
        models: [
          { id: "gpt-4.1", name: "gpt-4.1" },
          { id: "gpt-4.1-mini", name: "gpt-4.1-mini" },
        ],
      };
    });

    await render_dialog({ provider, onBeforeFetch });

    // extra_headers 开关关闭时不渲染编辑器控件
    expect(document.querySelector(".model-page__request-editor-control")).toBeNull();

    // 不支持速度等级的协议回退默认展示，0 展示为自动
    const summary = document.querySelector<HTMLElement>(".model-page__provider-model-summary")!;
    expect(summary.textContent).toBe(
      "app.model.thinking_level.high · model_page.fields.speed.default · model_page.fields.models.auto · model_page.fields.models.auto",
    );
    await act(async () => summary.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tooltip = document.querySelector('[role="tooltip"]')!;
    expect(tooltip.textContent).toContain("model_page.fields.thinking.title");
    expect(tooltip.textContent).toContain("model_page.fields.rpm_limit.title");

    // 点击获取先执行 onBeforeFetch 冲刷写队列，再拉取远端模型列表
    const fetch_button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "model_page.action.fetch",
    )!;
    await act(async () => fetch_button.click());
    expect(order).toEqual(["flush", "fetch"]);
  });

  it("行内删除在仅剩 1 个模型时弹警告，多个模型时经确认后调用 onDeleteModel", async () => {
    const model_1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" });
    const model_2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-4.1-mini" });
    const onDeleteModel = vi.fn(async () => true);

    await render_dialog({
      provider: create_provider_snapshot({ models: [model_1] }),
      onDeleteModel,
    });

    const single_delete_button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "model_page.action.delete",
    )!;
    await act(async () => single_delete_button.click());
    expect(push_toast_mock).toHaveBeenCalledWith(
      "warning",
      "model_page.feedback.delete_last_model",
    );
    expect(onDeleteModel).not.toHaveBeenCalled();

    await render_dialog({
      provider: create_provider_snapshot({ models: [model_1, model_2] }),
      onDeleteModel,
    });

    const delete_buttons = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
      (btn) => btn.textContent === "model_page.action.delete",
    );
    await act(async () => delete_buttons[1]!.click());
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "model_page.confirm.delete_model.description",
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[data-confirm="true"]')!.click(),
    );
    expect(onDeleteModel).toHaveBeenCalledExactlyOnceWith("m-2");
  });
});
