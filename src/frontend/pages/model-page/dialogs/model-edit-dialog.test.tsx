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

async function commit_input(input: HTMLInputElement, next: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    input.focus();
    setter.call(input, next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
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
      container = document.body.appendChild(document.createElement("div"));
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

  it("concurrency 校验非负整数提交限流，advanced 触发压缩预留修正并提示", async () => {
    const model = create_model_entry_snapshot({
      id: "m-1",
      agent: { context_window: AGENT_COMPACTION_RESERVE_TOKENS + 8_000, max_output_tokens: 4_000 },
    });
    const onPatch = vi.fn(async () => true);
    const onAgentLimitsAdjusted = vi.fn();

    await render_dialog({
      section: "concurrency",
      auth: "key",
      model,
      readonly: false,
      onPatch,
      onAgentLimitsAdjusted,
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
      agent: { context_window: AGENT_COMPACTION_RESERVE_TOKENS + 8_000, max_output_tokens: 8_000 },
    });
  });

  it("agyacp 下并发与高级受管字段全部显式展示且禁用", async () => {
    const model = create_model_entry_snapshot({
      id: "ag-1",
      agent_limits: { context_window: 500_000, max_output_tokens: 64_000 },
    });
    const base = {
      auth: "agyacp" as const,
      model,
      readonly: false,
      onPatch: vi.fn(async () => true),
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    };

    await render_dialog({ ...base, section: "concurrency" });
    for (const key of ["concurrency_limit", "rpm_limit"]) {
      expect(
        document.querySelector<HTMLInputElement>(
          `input[aria-label="model_page.fields.${key}.title"]`,
        )!.disabled,
      ).toBe(true);
    }

    await render_dialog({ ...base, section: "advanced" });
    for (const key of ["output_token_limit", "context_window"]) {
      expect(
        document.querySelector<HTMLInputElement>(
          `input[aria-label="model_page.fields.${key}.title"]`,
        )!.disabled,
      ).toBe(true);
    }
    const editors = document.querySelectorAll<HTMLElement>(".model-page__request-editor-control");
    expect(editors).toHaveLength(2);
    for (const editor of editors) expect(editor.dataset["readonly"]).toBe("true");
  });
});
