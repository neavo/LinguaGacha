import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

import { GlossaryEditDialog } from "./glossary-edit-dialog";

describe("GlossaryEditDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("支持切换大小写规则与保存、点击编辑区不误触换行，且只读态禁用编辑与保存", async () => {
    const on_change = vi.fn();
    const on_save = vi.fn(async () => undefined);
    const render_dialog = async (readonly: boolean): Promise<void> => {
      await act(async () => {
        root.render(
          <GlossaryEditDialog
            error_message={null}
            open
            entry={{ src: "hero", dst: "勇者", info: "主角", case_sensitive: false }}
            saving={false}
            readonly={readonly}
            on_change={on_change}
            on_save={on_save}
            on_close={vi.fn(async () => undefined)}
          />,
        );
      });
    };

    await render_dialog(false);

    const section = document.querySelector<HTMLElement>(".glossary-page__dialog-section")!;
    const wrap_btn = section.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    const initial_wrap = wrap_btn.getAttribute("aria-pressed");
    await act(async () => {
      section.querySelector<HTMLElement>(".cm-line")!.click();
      section.querySelector<HTMLElement>(".glossary-page__dialog-section-title")!.click();
    });
    expect(wrap_btn.getAttribute("aria-pressed")).toBe(initial_wrap);

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[aria-label="quality_rule_editor.rule.case_sensitive"] button[aria-pressed="false"]',
        )
        ?.click();
      [...document.querySelectorAll<HTMLButtonElement>("button")]
        .find((b) => b.textContent?.startsWith("app.action.save"))
        ?.click();
    });
    expect(on_change).toHaveBeenCalledWith({ case_sensitive: true });
    expect(on_save).toHaveBeenCalledOnce();

    await render_dialog(true);
    expect(
      document
        .querySelector<HTMLElement>('.cm-content[aria-label="quality_rule_editor.fields.source"]')
        ?.getAttribute("contenteditable"),
    ).toBe("false");
    expect(
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.startsWith("app.action.save"),
      )?.disabled,
    ).toBe(true);
  });
});
