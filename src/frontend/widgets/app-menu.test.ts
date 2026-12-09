import type { MouseEvent as ReactMouseEvent } from "react";
import { describe, expect, it } from "vitest";
import { open_context_menu_at_click_position, should_keep_submenu_open } from "./app-menu";

describe("app-menu", () => {
  it("忽略父子浮层焦点交接关闭信号，右键菜单按指针或键盘中心定位", () => {
    expect(should_keep_submenu_open(false, "focus-out")).toBe(true);
    expect(should_keep_submenu_open(true, "focus-out")).toBe(false);
    expect(should_keep_submenu_open(false, "trigger-press")).toBe(false);

    const button = document.createElement("button");
    button.getBoundingClientRect = () => new DOMRect(100, 200, 40, 20);
    const positions: number[][] = [];
    button.addEventListener("contextmenu", (e) => positions.push([e.clientX, e.clientY]));
    for (const detail of [1, 0]) {
      open_context_menu_at_click_position({
        currentTarget: button,
        detail,
        clientX: 5,
        clientY: 6,
        preventDefault: () => {},
      } as unknown as ReactMouseEvent<HTMLButtonElement>);
    }
    expect(positions).toEqual([
      [5, 6],
      [120, 210],
    ]);
  });
});
