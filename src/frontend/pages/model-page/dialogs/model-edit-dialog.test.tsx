import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_COMPACTION_RESERVE_TOKENS } from "@domain/model-agent";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import {
  create_model_entry_snapshot,
  create_provider_snapshot,
} from "@frontend/pages/model-page/model-test-fixture";
import { ModelEditDialog } from "./model-edit-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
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
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <TooltipProvider>
          <ModelEditDialog {...props} />
        </TooltipProvider>,
      ),
    );
  }

  it("编辑 model_id 拦同供应商重名并允许提交新名称", async () => {
    const model_1 = create_model_entry_snapshot({ id: "m-1", model_id: "gpt-4.1" });
    const model_2 = create_model_entry_snapshot({ id: "m-2", model_id: "gpt-4.1-mini" });
    const onPatch = vi.fn(async () => true);

    await render_dialog({
      provider: create_provider_snapshot({ models: [model_1, model_2] }),
      model: model_1,
      readonly: false,
      onPatch,
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    });

    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="model_page.fields.model_id.placeholder"]',
    )!;

    await commit_input(input, "gpt-4.1-mini");
    expect(onPatch).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(
      document.querySelector('button[aria-label="model_page.feedback.model_id_duplicated"]'),
    ).not.toBeNull();

    await commit_input(input, "gpt-5");
    expect(onPatch).toHaveBeenCalledExactlyOnceWith({ model_id: "gpt-5" });
  });

  it("校验阈值范围，并在 Agent 容量触发压缩预留修正时回调提示", async () => {
    const model = create_model_entry_snapshot({
      id: "m-1",
      agent: { context_window: AGENT_COMPACTION_RESERVE_TOKENS + 8_000, max_output_tokens: 4_000 },
    });
    const onPatch = vi.fn(async () => true);
    const onAgentLimitsAdjusted = vi.fn();

    await render_dialog({
      provider: create_provider_snapshot({ models: [model] }),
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
    expect(onPatch).toHaveBeenLastCalledWith({ threshold: { concurrency_limit: 4 } });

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

  it("按协议回退不支持的速度等级，并按认证模式隐藏或禁用受限区块", async () => {
    const model = create_model_entry_snapshot({
      id: "ag-1",
      request: { speed_level: "FAST", extra_body: {}, extra_body_custom_enable: false },
      agent_limits: { context_window: 500_000, max_output_tokens: 64_000 },
    });

    await render_dialog({
      provider: create_provider_snapshot({
        id: "antigravity",
        provider: "antigravity",
        group: "llm_preset",
        auth: "antigravity_acp",
        protocol: "antigravity-acp",
        models: [model],
      }),
      model,
      readonly: false,
      onPatch: vi.fn(async () => true),
      onAgentLimitsAdjusted: vi.fn(),
      onClose: vi.fn(),
    });

    expect(document.body.textContent).toContain("model_page.fields.speed.default");
    expect(document.body.textContent).not.toContain("model_page.fields.speed.fast");
    expect(
      document.querySelector('input[aria-label="model_page.fields.output_token_limit.title"]'),
    ).toBeNull();
    expect(document.body.textContent).not.toContain("model_page.fields.temperature.title");
    expect(document.body.textContent).not.toContain("model_page.fields.extra_body.title");
    const context_input = document.querySelector<HTMLInputElement>(
      'input[aria-label="model_page.fields.context_window.title"]',
    )!;
    expect(context_input.disabled).toBe(true);
    expect(context_input.value).toBe("500000");
  });
});
