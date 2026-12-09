import { describe, expect, it } from "vitest";
import {
  is_action_shortcut_event,
  is_dialog_primary_shortcut_event,
  resolve_shortcut_platform,
  should_ignore_action_shortcut_event,
} from "./keyboard-shortcuts";

type ShortcutInput = {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  target?: EventTarget | null;
};

const ev = (input: ShortcutInput): KeyboardEvent =>
  ({
    key: input.key,
    ctrlKey: input.ctrlKey ?? false,
    metaKey: input.metaKey ?? false,
    altKey: input.altKey ?? false,
    shiftKey: input.shiftKey ?? false,
    isComposing: input.isComposing ?? false,
    repeat: input.repeat ?? false,
    target: input.target ?? null,
  }) as KeyboardEvent;

describe("keyboard shortcuts", () => {
  it("按平台识别快捷键并拒绝冲突修饰键与输入法组词", () => {
    expect(resolve_shortcut_platform({ platform: "MacIntel" })).toBe("mac");
    expect(resolve_shortcut_platform({ platform: "Win32" })).toBe("default");
    const cases = [
      ["default", "save", { key: "s", ctrlKey: true }, true],
      ["default", "follow_latest", { key: "e", ctrlKey: true }, true],
      ["default", "delete", { key: "Delete" }, true],
      ["default", "save", { key: "s", metaKey: true }, false],
      ["mac", "follow_latest", { key: "e", metaKey: true }, true],
      ["mac", "save", { key: "s", metaKey: true }, true],
      ["mac", "delete", { key: "Backspace", metaKey: true }, true],
      ["default", "save", { key: "s", ctrlKey: true, isComposing: true }, false],
      ["default", "create", { key: "n", ctrlKey: true, altKey: true }, false],
      ["default", "follow_latest", { key: "e", ctrlKey: true, shiftKey: true }, false],
    ] as const;
    for (const [platform, action, input, expected] of cases) {
      expect(is_action_shortcut_event(ev(input), action, platform)).toBe(expected);
    }
  });

  it("页面级快捷键隔离输入框、编辑器与弹窗，放宽文本编辑时仍隔离弹窗", () => {
    const input = document.createElement("input");
    const editor = Object.assign(document.createElement("div"), { className: "cm-editor" });
    const editor_child = editor.appendChild(document.createElement("span"));
    for (const role of ["dialog", "alertdialog"]) {
      const dialog = document.createElement("div");
      dialog.setAttribute("role", role);
      const dialog_child = dialog.appendChild(document.createElement("button"));
      document.body.append(input, editor, dialog);
      try {
        expect(
          [input, editor_child, dialog_child].map((target) =>
            should_ignore_action_shortcut_event(ev({ key: "Delete", target })),
          ),
        ).toEqual([true, true, true]);
        expect(
          should_ignore_action_shortcut_event(
            ev({ key: "e", ctrlKey: true, target: dialog_child }),
            true,
          ),
        ).toBe(true);
        expect(
          should_ignore_action_shortcut_event(ev({ key: "n", target: editor_child }), true),
        ).toBe(false);
      } finally {
        input.remove();
        editor.remove();
        dialog.remove();
      }
    }
  });

  it("弹窗主操作仅响应本弹窗内的有效按键", () => {
    const popup = document.createElement("div");
    const input = popup.appendChild(document.createElement("input"));
    const button = popup.appendChild(document.createElement("button"));
    const textarea = popup.appendChild(document.createElement("textarea"));
    const outside = document.createElement("input");
    document.body.append(popup, outside);
    try {
      const cases: [ShortcutInput, "save" | "submit", boolean][] = [
        [{ key: "Enter", target: popup }, "submit", true],
        [{ key: "Enter", target: input }, "submit", true],
        [{ key: "Enter", target: button }, "submit", false],
        [{ key: "Enter", target: textarea }, "submit", false],
        [{ key: "Enter", target: outside }, "submit", false],
        [{ key: "Enter", target: input, isComposing: true }, "submit", false],
        [{ key: "Enter", target: input, shiftKey: true }, "submit", false],
        [{ key: "Enter", target: input, repeat: true }, "submit", false],
        [{ key: "Enter", target: input }, "save", false],
        [{ key: "s", ctrlKey: true, target: textarea }, "save", true],
        [{ key: "s", ctrlKey: true, target: outside }, "save", false],
        [{ key: "s", ctrlKey: true, target: input }, "submit", false],
      ];
      expect(
        cases.map(([input_ev, shortcut]) =>
          is_dialog_primary_shortcut_event(ev(input_ev), shortcut, popup, "default"),
        ),
      ).toEqual(cases.map(([, , expected]) => expected));
    } finally {
      popup.remove();
      outside.remove();
    }
  });
});
