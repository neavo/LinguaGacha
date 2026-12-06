import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_COMPACTION_RESERVE_TOKENS } from "@domain/model-agent";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { create_model_entry_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { ModelEditDialog } from "./model-edit-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/widgets/app-editor/app-editor", () => ({
  AppEditor: (props: { class_name?: string; read_only?: boolean }) => (
    <div className={props.class_name} data-readonly={props.read_only ? "true" : undefined} />
  ),
}));

/** 模拟用户输入并回车提交。 */
async function commit_input(input: HTMLInputElement, next: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    input.focus();
    setter.call(input, next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

describe("ModelEditDialog", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function render_dialog(props: Parameters<typeof ModelEditDialog>[0]): Promise<void> {
    if (!container) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () =>
      root!.render(
        <TooltipProvider>
          <ModelEditDialog {...props} />
        </TooltipProvider>,
      ),
    );
  }

  it("concurrency 模式校验非负整数范围并提交限流补丁", async () => {
    const model = create_model_entry_snapshot({ id: "m-1" });
    const onPatch = vi.fn(async () => true);

    await render_dialog({
      section: "concurrency",
      auth: "key",
      model,
      readonly: false,
      onPatch,
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    });

    const concurrency = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.concurrency_limit.title"]',
    )!;
    await commit_input(concurrency, "-1");
    expect(onPatch).not.toHaveBeenCalled();
    expect(concurrency.getAttribute("aria-invalid")).toBe("true");

    await commit_input(concurrency, "4");
    expect(onPatch).toHaveBeenCalledExactlyOnceWith({ threshold: { concurrency_limit: 4 } });
  });

  it("advanced 模式在 Agent 容量触发压缩预留修正时回调提示并提交规范值", async () => {
    const model = create_model_entry_snapshot({
      id: "m-1",
      agent: { context_window: AGENT_COMPACTION_RESERVE_TOKENS + 8_000, max_output_tokens: 4_000 },
    });
    const onPatch = vi.fn(async () => true);
    const onAgentLimitsAdjusted = vi.fn();

    await render_dialog({
      section: "advanced",
      auth: "key",
      model,
      readonly: false,
      onPatch,
      onAgentLimitsAdjusted,
      onClose: vi.fn(),
    });

    const max_output = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.max_output_tokens.title"]',
    )!;
    await commit_input(max_output, "50000");
    expect(onAgentLimitsAdjusted).toHaveBeenCalledOnce();
    expect(onPatch).toHaveBeenLastCalledWith({
      agent: {
        context_window: AGENT_COMPACTION_RESERVE_TOKENS + 8_000,
        max_output_tokens: 8_000,
      },
    });
  });

  it("agyacp 下并发限制与高级设置全部显式展示，不可编辑项设为禁用态", async () => {
    const model = create_model_entry_snapshot({
      id: "ag-1",
      agent_limits: { context_window: 500_000, max_output_tokens: 64_000 },
    });

    await render_dialog({
      section: "concurrency",
      auth: "agyacp",
      model,
      readonly: false,
      onPatch: vi.fn(async () => true),
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    });

    const concurrency_input = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.concurrency_limit.title"]',
    )!;
    const rpm_input = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.rpm_limit.title"]',
    )!;
    expect(concurrency_input.disabled).toBe(true);
    expect(rpm_input.disabled).toBe(true);

    await render_dialog({
      section: "advanced",
      auth: "agyacp",
      model,
      readonly: false,
      onPatch: vi.fn(async () => true),
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    });

    const output_limit = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.output_token_limit.title"]',
    )!;
    const context_input = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.context_window.title"]',
    )!;
    expect(output_limit.disabled).toBe(true);
    expect(context_input.disabled).toBe(true);

    // 采样参数开关均显式展示且禁用。
    for (const key of ["model_page.fields.top_p.title", "model_page.fields.temperature.title"]) {
      const buttons = [
        ...document.querySelectorAll<HTMLButtonElement>(`[aria-label="${key}"] button`),
      ];
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) expect(button.disabled).toBe(true);
    }

    const editors = document.querySelectorAll<HTMLElement>(".model-page__request-editor-control");
    expect(editors).toHaveLength(2);
    for (const editor of editors) expect(editor.dataset["readonly"]).toBe("true");
  });
});
