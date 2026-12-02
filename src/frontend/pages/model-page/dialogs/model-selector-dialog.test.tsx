import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelSelectorDialog } from "@frontend/pages/model-page/dialogs/model-selector-dialog";
import { create_model_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import type { ModelListResult } from "@shared/model-catalog";

const { api_fetch_mock, push_toast, translate } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_toast: vi.fn(),
  translate: (key: string) => key, // 与真实语言上下文一样保持稳定引用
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

  /** 卸载当前弹窗，模拟编辑入口关闭。 */
  async function unmount_dialog(): Promise<void> {
    await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  }

  /** 每次挂载模拟新打开的目录选择器。 */
  async function render_dialog(): Promise<void> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ModelSelectorDialog
          model={create_model_snapshot()}
          readonly={false}
          submitting={false}
          onConfirm={() => {}}
          onClose={() => {}}
        />,
      );
    });
  }

  it("按配置条目查询目录，返回后按型号展示并选中当前模型", async () => {
    const pending = Promise.withResolvers<ModelListResult>();
    api_fetch_mock.mockReturnValue(pending.promise);
    await render_dialog();
    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/models/list-available", {
      model_id: "model-1",
    });
    expect(document.querySelector("[aria-pressed]")).toBeNull();
    await act(async () =>
      pending.resolve({ models: [{ id: "alpha-model", name: "Display title" }] }),
    );
    expect(document.querySelector('[aria-pressed="true"]')?.textContent).toBe("alpha-model");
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
    expect(document.querySelector("[aria-pressed]")?.textContent).toBe("fresh");
    expect(push_toast).not.toHaveBeenCalled();
  });
});
