import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDropTarget } from "./file-drop-target";

async function dispatch_drag(
  target: Element,
  type: string,
  files: readonly File[] = [],
  types: readonly string[] = ["Files"],
): Promise<DragEvent> {
  const event = new DragEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, files, dropEffect: "none" } });
  await act(async () => target.dispatchEvent(event));
  return event;
}

describe("FileDropTarget", () => {
  let root: Root | null = null;
  let target: HTMLDivElement;
  const target_ref = createRef<HTMLElement>();
  const on_files = vi.fn(async (_files: readonly File[]) => undefined);

  afterEach(async () => {
    await act(async () => root?.unmount());
    target?.remove();
    target_ref.current = null;
    root = null;
    on_files.mockClear();
  });

  async function render_target(enabled = true) {
    if (root === null) {
      target = document.body.appendChild(document.createElement("div"));
      target_ref.current = target;
      root = createRoot(target);
    }
    await act(async () =>
      root?.render(
        <>
          <div />
          <FileDropTarget
            label="Drop files"
            target_ref={target_ref}
            enabled={enabled}
            on_files={on_files}
          />
        </>,
      ),
    );
  }

  const overlay_visible = () => target.querySelector('[data-active="true"]') !== null;

  it("跨子元素保持遮罩，离开、放下与失焦结束反馈；非文件拖拽保留冒泡且卸载清理监听", async () => {
    await render_target();
    const child = target.firstElementChild!;
    await dispatch_drag(target, "dragenter");
    await dispatch_drag(child, "dragenter");
    await dispatch_drag(target, "dragleave");
    expect(overlay_visible()).toBe(true);
    await dispatch_drag(child, "dragleave");
    expect(overlay_visible()).toBe(false);

    await dispatch_drag(child, "dragenter");
    const file = new File([], "image.png", { type: "image/png" });
    expect((await dispatch_drag(child, "drop", [file])).defaultPrevented).toBe(true);
    expect(on_files).toHaveBeenCalledExactlyOnceWith([file]);
    expect(overlay_visible()).toBe(false);

    await dispatch_drag(child, "dragenter");
    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(overlay_visible()).toBe(false);

    const bubbling = vi.fn();
    document.body.addEventListener("drop", bubbling);
    try {
      expect((await dispatch_drag(target, "drop", [], ["text/plain"])).defaultPrevented).toBe(
        false,
      );
      expect(bubbling).toHaveBeenCalledOnce();
      await act(async () => root?.unmount());
      root = null;
      expect((await dispatch_drag(target, "drop")).defaultPrevented).toBe(false);
    } finally {
      document.body.removeEventListener("drop", bubbling);
    }
  });

  it("禁用清除反馈并拒绝文件，恢复后继续接收", async () => {
    await render_target();
    await dispatch_drag(target, "dragenter");
    await render_target(false);
    expect(overlay_visible()).toBe(false);
    expect((await dispatch_drag(target, "dragover")).dataTransfer?.dropEffect).toBe("none");
    expect((await dispatch_drag(target, "drop")).defaultPrevented).toBe(true);
    expect(on_files).not.toHaveBeenCalled();

    await render_target(true);
    await dispatch_drag(target, "dragenter");
    expect(overlay_visible()).toBe(true);
    expect((await dispatch_drag(target, "dragover")).dataTransfer?.dropEffect).toBe("copy");
  });
});
