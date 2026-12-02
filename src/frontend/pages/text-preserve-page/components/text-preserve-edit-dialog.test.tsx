import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

import { TextPreserveEditDialog } from "./text-preserve-edit-dialog";

describe("TextPreserveEditDialog", () => {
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

  it("点击各字段正文与标题时保持换行设置", async () => {
    await act(async () => {
      root.render(
        <TextPreserveEditDialog
          open
          entry={{ src: "hero", info: "主角" }}
          saving={false}
          readonly={false}
          error_message={null}
          on_change={vi.fn()}
          on_save={vi.fn(async () => undefined)}
          on_close={vi.fn(async () => undefined)}
        />,
      );
    });

    const sections = document.querySelectorAll<HTMLElement>(".text-preserve-page__dialog-section");
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      const content = section.querySelector<HTMLElement>(".cm-line")!;
      const wrap_action = section.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
      const initial_wrap_state = wrap_action.getAttribute("aria-pressed");

      await act(async () => content.click());
      expect(wrap_action.getAttribute("aria-pressed")).toBe(initial_wrap_state);
      await act(async () =>
        section.querySelector<HTMLElement>(".text-preserve-page__dialog-section-title")!.click(),
      );
      expect(wrap_action.getAttribute("aria-pressed")).toBe(initial_wrap_state);
    }
  });

  it("标记规则校验错误，并在只读时保留字段但禁用保存", async () => {
    const on_save = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        <TextPreserveEditDialog
          open
          entry={{ src: "\\U00110000", info: "非法转义" }}
          saving={false}
          readonly
          error_message="非法转义"
          on_change={vi.fn()}
          on_save={on_save}
          on_close={vi.fn(async () => undefined)}
        />,
      );
    });

    const rule = document.querySelector<HTMLElement>(
      '.cm-content[aria-label="quality_rule_editor.fields.rule"]',
    );
    expect(rule?.getAttribute("contenteditable")).toBe("false");
    expect(rule?.getAttribute("aria-invalid")).toBe("true");
    expect(find_button("app.action.save")?.disabled).toBe(true);
    await act(async () => press_save_in(rule!));
    expect(on_save).not.toHaveBeenCalled();
  });
  it("编辑器内的 Ctrl+S 冒泡到弹窗并提交保存", async () => {
    const on_save = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        <TextPreserveEditDialog
          open
          entry={{ src: "hero", info: "主角" }}
          saving={false}
          readonly={false}
          error_message={null}
          on_change={vi.fn()}
          on_save={on_save}
          on_close={vi.fn(async () => undefined)}
        />,
      );
    });

    const rule = document.querySelector<HTMLElement>(
      '.cm-content[aria-label="quality_rule_editor.fields.rule"]',
    )!;
    await act(async () => press_save_in(rule));
    expect(on_save).toHaveBeenCalledOnce();
  });
  it("校验失败后将焦点定位到规则编辑器", async () => {
    await act(async () =>
      root.render(
        <TextPreserveEditDialog
          open
          entry={{ src: "[", info: "" }}
          saving={false}
          readonly={false}
          error_message="规则无效"
          on_change={vi.fn()}
          on_close={vi.fn()}
          on_save={async (on_invalid) => on_invalid()}
        />,
      ),
    );
    const save = find_button("app.action.save")!;
    save.focus();
    await act(async () => save.click());
    const rule = document.querySelector(
      '.cm-content[aria-label="quality_rule_editor.fields.rule"]',
    );
    expect(document.activeElement).toBe(rule);
    expect(rule?.getAttribute("aria-invalid")).toBe("true");
  });
});

/** 在编辑器内按 Ctrl+S，经弹窗内冒泡验证快捷键链路。 */
function press_save_in(target: HTMLElement): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
}

/** 按可见动作文字查找按钮，允许按钮同时展示快捷键提示。 */
function find_button(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.textContent?.startsWith(text),
  );
}
