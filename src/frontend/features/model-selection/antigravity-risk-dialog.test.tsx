import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirm_antigravity_risk, settle_antigravity_risk } from "./antigravity-risk";
import { AntigravityRiskDialog } from "./antigravity-risk-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("AntigravityRiskDialog", () => {
  let root: Root | null = null;

  afterEach(async () => {
    settle_antigravity_risk(false);
    if (root !== null) {
      await act(async () => root?.unmount());
      root = null;
    }
  });

  const mount = async () => {
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<AntigravityRiskDialog />));
  };

  it("弹窗立即可点确认且可取消，确认与取消分别结算结果，卸载时自动取消挂起请求", async () => {
    await mount();
    expect(document.querySelector('[data-slot="alert-dialog-primary-action"]')).toBeNull();

    // 1. 取消按钮可用且主操作无倒计时，点击取消返回 false。
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = confirm_antigravity_risk();
    });
    const cancel = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!;
    const primary = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-primary-action"]',
    )!;
    expect(cancel).not.toBeNull();
    expect(primary.disabled).toBe(false);
    await act(async () => cancel.click());
    expect(await pending).toBe(false);

    // 2. 点击确认返回 true。
    await act(async () => {
      pending = confirm_antigravity_risk();
    });
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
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
