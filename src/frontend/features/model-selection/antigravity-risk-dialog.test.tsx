import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirm_antigravity_risk, settle_antigravity_risk } from "./antigravity-risk";
import { AntigravityRiskDialog } from "./antigravity-risk-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string) =>
      key === "app.model.antigravity_risk_notice"
        ? "risk notice\navoid <translation>translation model</translation>"
        : key,
  }),
}));

describe("AntigravityRiskDialog", () => {
  let root: Root | null = null;

  afterEach(async () => {
    settle_antigravity_risk(false);
    if (root !== null) {
      await act(async () => root?.unmount());
      root = null;
    }
    vi.useRealTimers();
  });

  const mount = async () => {
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<AntigravityRiskDialog />));
  };

  it("弹窗着色渲染翻译模型提示并启用确认倒计时，取消、确认与卸载均按结果结算", async () => {
    vi.useFakeTimers();
    await mount();
    expect(document.querySelector('[data-slot="alert-dialog-primary-action"]')).toBeNull();

    // 1. 打开时渲染翻译模型着色片段，取消立即可用而主操作处于倒计时锁定态。
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = confirm_antigravity_risk();
    });
    const highlight = document.querySelector<HTMLSpanElement>(
      '[data-slot="alert-dialog-description"] span',
    );
    expect(highlight?.textContent).toBe("translation model");
    expect(highlight?.className).toContain("font-semibold");
    expect(highlight?.className).toContain("text-[color:var(--ui-model-usage-translation)]");

    const cancel = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!;
    const primary = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-primary-action"]',
    )!;
    expect(cancel.disabled).toBe(false);
    expect(primary.disabled).toBe(true);
    await act(async () => cancel.click());
    expect(await pending).toBe(false);

    // 2. 倒计时结束后主操作开放，点击确认返回 true。
    await act(async () => {
      pending = confirm_antigravity_risk();
    });
    const delayed_primary = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-primary-action"]',
    )!;
    expect(delayed_primary.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(Number.parseInt(delayed_primary.textContent ?? "", 10) * 1_000);
    });
    expect(delayed_primary.disabled).toBe(false);
    await act(async () => delayed_primary.click());
    expect(await pending).toBe(true);

    // 3. 挂起期间宿主卸载时自动结算为 false，避免调用方悬空。
    await act(async () => {
      pending = confirm_antigravity_risk();
    });
    await act(async () => root?.unmount());
    root = null;
    expect(await pending).toBe(false);
  });
});
