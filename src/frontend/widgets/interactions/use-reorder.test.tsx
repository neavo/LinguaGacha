import { type JSX, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DragDropManager, DragEndEvent, DragOverEvent, DragStartEvent } from "@dnd-kit/react";
import { useReorder } from "./use-reorder";

describe("useReorder", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;
  let reorder: ReturnType<typeof useReorder>;
  const stop = vi.fn();
  const manager = {
    actions: { stop },
    registry: { draggables: { get: () => ({ handle: container.querySelector("button") }) } },
  } as unknown as DragDropManager;
  const source = { id: "a" };
  const target = { id: "c" };
  const start = { operation: { source } } as DragStartEvent;
  const over = { operation: { source, target } } as DragOverEvent;
  const end = { canceled: false, operation: { source, target } } as DragEndEvent;

  function Fixture(props: Parameters<typeof useReorder>[0]): JSX.Element {
    reorder = useReorder(props);
    return (
      <div>
        {reorder.ordered_ids.join(",")}
        <button aria-label="移动" disabled={reorder.pending} />
      </div>
    );
  }

  async function render(props: Parameters<typeof useReorder>[0]) {
    if (root === null) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => root?.render(<Fixture {...props} />));
  }

  afterEach(async () => {
    await act(async () => root?.unmount());
    container.remove();
    root = null;
    stop.mockClear();
  });

  it("同帧松手提交并防重入；拖拽期间 reset 复位顺序但保持拖拽态继续重排", async () => {
    const pending = Promise.withResolvers<void>();
    const save = vi.fn(() => pending.promise);
    await render({ ids: ["a", "b", "c"], disabled: false, on_reorder: save });
    act(() => {
      reorder.events.onDragStart(start, manager);
      reorder.events.onDragOver(over, manager);
      reorder.events.onDragEnd(end, manager);
      reorder.submit(["c", "b", "a"]);
    });
    expect(save).toHaveBeenCalledExactlyOnceWith(["b", "c", "a"]);
    expect(container.textContent).toBe("b,c,a");
    await act(async () => pending.resolve());

    save.mockClear().mockResolvedValue(undefined);
    act(() => {
      reorder.events.onDragStart(start, manager);
      reorder.events.onDragOver(over, manager);
    });
    expect(container.textContent).toBe("b,c,a");
    act(() => reorder.reset());
    expect(container.textContent).toBe("a,b,c");
    expect(reorder.active_id).toBe("a");
    await act(async () => {
      reorder.events.onDragOver(
        { operation: { source, target: { id: "b" } } } as DragOverEvent,
        manager,
      );
      reorder.events.onDragEnd(
        { canceled: false, operation: { source, target: { id: "b" } } } as DragEndEvent,
        manager,
      );
    });
    expect(save).toHaveBeenCalledExactlyOnceWith(["b", "a", "c"]);
  });

  it("键盘保存结束后恢复手柄焦点，用户转向其它控件时保留新焦点", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let finish!: () => void;
    const save = () => new Promise<void>((r) => void (finish = r));
    await render({ ids: ["a", "b", "c"], disabled: false, on_reorder: save });
    const handle = container.querySelector("button")!;
    const other = container.appendChild(document.createElement("button"));
    const kb_start = {
      cancelable: false,
      operation: {
        source: { ...source, handle },
        activatorEvent: new KeyboardEvent("keydown", { code: "Space" }),
      },
    } as unknown as DragStartEvent;

    for (const change_focus of [false, true]) {
      handle.focus();
      act(() => {
        reorder.events.onDragStart(kb_start, manager);
        reorder.events.onDragOver(over, manager);
        reorder.events.onDragEnd(end, manager);
      });
      other.focus();
      other.blur();
      if (change_focus) other.focus();
      await act(async () => finish());
      expect(document.activeElement).toBe(change_focus ? other : handle);
    }
  });

  it("cancel/blur/members/permission 均终止预览并交回当前数据，不提交过期顺序", async () => {
    for (const reason of ["cancel", "blur", "members", "permission"] as const) {
      stop.mockClear();
      const save = vi.fn(async () => {});
      const props = { ids: ["a", "b", "c"], disabled: false, on_reorder: save };
      await render(props);
      act(() => {
        reorder.events.onDragStart(start, manager);
        reorder.events.onDragOver(over, manager);
      });
      if (reason === "members") await render({ ...props, ids: ["b", "c", "d"] });
      else if (reason === "permission") await render({ ...props, disabled_ids: ["a"] });
      else if (reason === "blur") act(() => void window.dispatchEvent(new Event("blur")));
      else act(() => reorder.events.onDragEnd({ ...end, canceled: true }, manager));

      act(() => reorder.events.onDragEnd(end, manager));
      expect(save).not.toHaveBeenCalled();
      expect(container.textContent).toBe(reason === "members" ? "b,c,d" : "a,b,c");
      expect(reorder.active_id).toBeNull();
      if (reason !== "cancel") expect(stop).toHaveBeenCalledWith({ canceled: true });
    }
  });
});
