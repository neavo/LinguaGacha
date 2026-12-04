import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelSelectorDialog } from "@frontend/pages/model-page/dialogs/model-selector-dialog";
import type { ModelListResult } from "@shared/model-catalog";

const { api_fetch_mock, push_toast, translate } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_toast: vi.fn(),
  translate: (key: string) => key,
}));

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
}));

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast,
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: translate }),
}));

describe("ModelSelectorDialog", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await unmount_dialog();
    api_fetch_mock.mockReset();
    push_toast.mockReset();
  });

  async function unmount_dialog(): Promise<void> {
    await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  }

  async function render_dialog(onConfirm = vi.fn()): Promise<void> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ModelSelectorDialog
          provider_id="provider-1"
          existing_model_ids={new Set(["alpha-model"])}
          readonly={false}
          submitting={false}
          onConfirm={onConfirm}
          onClose={() => {}}
        />,
      );
    });
  }

  it("按供应商查询远端目录，已有模型锁定标记，仅提交新勾选的模型列表", async () => {
    const onConfirm = vi.fn();
    const pending = Promise.withResolvers<ModelListResult>();
    api_fetch_mock.mockReturnValue(pending.promise);
    await render_dialog(onConfirm);
    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/models/providers/list-available", {
      provider_id: "provider-1",
    });
    expect(document.querySelector("[aria-pressed]")).toBeNull();
    await act(async () =>
      pending.resolve({
        models: [
          { id: "alpha-model", name: "Alpha" },
          { id: "beta-model", name: "Beta" },
          { id: "gamma-model", name: "Gamma" },
        ],
      }),
    );

    const items = [...document.querySelectorAll<HTMLButtonElement>(".model-page__selector-item")];
    expect(items[0]?.disabled).toBe(true);
    expect(items[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(items[0]?.textContent).toContain("model_page.dialog.selector.added");

    const confirm_button = () =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        button.textContent?.startsWith("app.action.confirm"),
      )!;
    expect(confirm_button().disabled).toBe(true);

    await act(async () => {
      items[1]!.click();
      items[2]!.click();
    });
    expect(items[1]?.getAttribute("aria-pressed")).toBe("true");
    expect(items[2]?.getAttribute("aria-pressed")).toBe("true");
    expect(confirm_button().disabled).toBe(false);
    await act(async () => confirm_button().click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(["beta-model", "gamma-model"]);
  });

  it("关闭重开后丢弃上一轮的迟到结果与失败通知", async () => {
    const stale = Promise.withResolvers<ModelListResult>();
    api_fetch_mock
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ models: [{ id: "fresh", name: "Fresh" }] });
    await render_dialog();
    await unmount_dialog();
    await render_dialog();
    await act(async () => stale.reject(new Error("late failure")));
    expect(document.querySelector(".model-page__selector-item")?.textContent).toContain("fresh");
    expect(push_toast).not.toHaveBeenCalled();
  });
});
