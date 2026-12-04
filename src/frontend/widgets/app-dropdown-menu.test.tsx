import { type JSX, act, createRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppDropdownMenuSub,
  AppDropdownMenuSubTrigger,
  AppDropdownMenuTrigger,
} from "./app-dropdown-menu";

it.each([false, true])("下拉菜单窗口失活后关闭并可重新展开，受控=%s", async (controlled) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const actions = createRef<{ close: () => void; unmount: () => void }>();
  /** 同一关闭通知覆盖内部状态与消费方受控状态。 */
  function Menu(): JSX.Element {
    const [open, set_open] = useState(false);
    return (
      <AppDropdownMenu
        actionsRef={controlled ? actions : undefined}
        open={controlled ? open : undefined}
        onOpenChange={set_open}
      >
        <AppDropdownMenuTrigger>菜单</AppDropdownMenuTrigger>
        <AppDropdownMenuContent>选项</AppDropdownMenuContent>
      </AppDropdownMenu>
    );
  }
  try {
    await act(async () => root.render(<Menu />));
    const trigger = host.querySelector("button")!;
    await act(async () => trigger.click());
    expect(document.querySelector('[role="menu"][data-open]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(document.querySelector('[role="menu"][data-open]')).toBeNull();
    expect(host.querySelector("button")).toBe(trigger);
    await act(async () => trigger.click());
    expect(document.querySelector('[role="menu"][data-open]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("菜单项与子菜单触发器的 selected 三态分别输出对应 data-selected 与 aria-current", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <AppDropdownMenu defaultOpen>
          <AppDropdownMenuTrigger>菜单</AppDropdownMenuTrigger>
          <AppDropdownMenuContent>
            <AppDropdownMenuItem>普通项</AppDropdownMenuItem>
            <AppDropdownMenuItem selected={false}>未选项</AppDropdownMenuItem>
            <AppDropdownMenuItem selected={true}>已选项</AppDropdownMenuItem>
            <AppDropdownMenuSub>
              <AppDropdownMenuSubTrigger>普通子菜单</AppDropdownMenuSubTrigger>
            </AppDropdownMenuSub>
            <AppDropdownMenuSub>
              <AppDropdownMenuSubTrigger selected={false}>未选子菜单</AppDropdownMenuSubTrigger>
            </AppDropdownMenuSub>
            <AppDropdownMenuSub>
              <AppDropdownMenuSubTrigger selected={true}>已选子菜单</AppDropdownMenuSubTrigger>
            </AppDropdownMenuSub>
          </AppDropdownMenuContent>
        </AppDropdownMenu>,
      ),
    );
    const items = [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')];
    const triggers = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ];
    for (const group of [items, triggers]) {
      expect(group[0]?.hasAttribute("data-selected")).toBe(false);
      expect(group[0]?.hasAttribute("aria-current")).toBe(false);
      expect(group[1]?.getAttribute("data-selected")).toBe("false");
      expect(group[1]?.hasAttribute("aria-current")).toBe(false);
      expect(group[2]?.getAttribute("data-selected")).toBe("true");
      expect(group[2]?.getAttribute("aria-current")).toBe("true");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
