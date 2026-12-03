import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { SearchBasicSettingsDialog } from "./search-basic-settings-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

it("编辑密钥时按 Esc 会提交草稿并关闭设置", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const save = vi.fn(async () => true);
  const close = vi.fn();
  try {
    await act(async () =>
      root.render(
        <SearchBasicSettingsDialog
          model={{
            id: "exa",
            name: "Exa",
            docs_url: "https://example.test/docs",
            api_key: "no_key_required",
            icon: null,
          }}
          readonly={false}
          test_disabled={false}
          on_close={close}
          on_save={save}
          on_test={() => {}}
        />,
      ),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog));
    const key = dialog.querySelector<HTMLInputElement>("input:not([readonly])")!;
    await act(async () => {
      key.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        key,
        " new-key ",
      );
      key.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      key.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(close).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledExactlyOnceWith("new-key");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
