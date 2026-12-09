import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PathDropOptions, usePathDrop } from "@frontend/widgets/file-drop-zone/use-path-drop";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

function DropProbe(props: PathDropOptions) {
  const { drop_active, drop_handlers } = usePathDrop(props);
  return (
    <div data-testid="zone" data-drop-active={drop_active ? "true" : undefined} {...drop_handlers}>
      <span data-testid="child">文件内容</span>
    </div>
  );
}

function drag_event(type: string, paths: string[] = []): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      files: paths.map((path) => new File([], path)),
      types: ["Files"],
      getData: () => "",
      dropEffect: "",
    },
  });
  return event;
}

describe("usePathDrop", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock({ methods: { getPathForFile: (file) => file.name } }),
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const query = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

  it("按单选/批量/空路径与禁用状态分发拖放结果并拦截默认打开", async () => {
    const cases = [
      {
        paths: ["E:/a.txt"],
        batch: false,
        disabled: false,
        single: [["E:/a.txt"]],
        multi: [],
        issue: [],
      },
      {
        paths: ["E:/a.txt", "E:/b.md"],
        batch: false,
        disabled: false,
        single: [],
        multi: [],
        issue: [["multiple"]],
      },
      {
        paths: ["E:/a.txt", "E:/b.md"],
        batch: true,
        disabled: false,
        single: [],
        multi: [[["E:/a.txt", "E:/b.md"]]],
        issue: [],
      },
      { paths: [], batch: true, disabled: false, single: [], multi: [], issue: [["unavailable"]] },
      { paths: ["E:/a.txt"], batch: false, disabled: true, single: [], multi: [], issue: [] },
    ];
    for (const c of cases) {
      const on_path_drop = vi.fn();
      const on_paths_drop = vi.fn();
      const on_drop_issue = vi.fn();
      await act(async () =>
        root.render(
          <DropProbe
            disabled={c.disabled}
            {...(c.batch ? { on_paths_drop } : { on_path_drop })}
            on_drop_issue={on_drop_issue}
          />,
        ),
      );
      const drop = drag_event("drop", c.paths);
      await act(async () => query("zone").dispatchEvent(drop));
      expect(drop.defaultPrevented).toBe(true);
      expect(on_path_drop.mock.calls).toEqual(c.single);
      expect(on_paths_drop.mock.calls).toEqual(c.multi);
      expect(on_drop_issue.mock.calls).toEqual(c.issue);
    }

    const over = drag_event("dragover");
    await act(async () => query("zone").dispatchEvent(over));
    expect(over.defaultPrevented).toBe(true);
    expect((over as DragEvent).dataTransfer!.dropEffect).toBe("none");
    expect(query("zone").dataset.dropActive).toBeUndefined();
  });

  it("经过子元素保持高亮，离开最外层或落下后清除", async () => {
    await act(async () => root.render(<DropProbe on_path_drop={vi.fn()} />));
    await act(async () => query("zone").dispatchEvent(drag_event("dragenter")));
    await act(async () => query("child").dispatchEvent(drag_event("dragenter")));
    await act(async () => query("child").dispatchEvent(drag_event("dragleave")));
    expect(query("zone").dataset.dropActive).toBe("true");
    await act(async () => query("zone").dispatchEvent(drag_event("dragleave")));
    expect(query("zone").dataset.dropActive).toBeUndefined();

    await act(async () => query("zone").dispatchEvent(drag_event("dragenter")));
    await act(async () => query("zone").dispatchEvent(drag_event("drop", ["E:/a.txt"])));
    expect(query("zone").dataset.dropActive).toBeUndefined();
  });
});
