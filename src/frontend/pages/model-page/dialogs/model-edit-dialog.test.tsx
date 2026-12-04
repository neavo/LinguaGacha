import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_COMPACTION_RESERVE_TOKENS } from "@domain/model-agent";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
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

  it("advanced 模式在 agyacp 下以只读态展示托管容量并隐藏受限区块", async () => {
    const model = create_model_entry_snapshot({
      id: "ag-1",
      agent_limits: { context_window: 500_000, max_output_tokens: 64_000 },
    });

    await render_dialog({
      section: "advanced",
      auth: "agyacp",
      model,
      readonly: false,
      onPatch: vi.fn(async () => true),
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    });

    const context_input = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.context_window.title"]',
    )!;
    expect(context_input.disabled).toBe(true);
    expect(context_input.value).toBe("500000");
    expect(document.querySelector(".model-page__request-editor-control")).toBeNull();
  });
});
