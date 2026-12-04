import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelCategoryCard } from "./model-category-card";

type DroppableOptions = {
  id: string;
  disabled?: boolean;
  data?: { group?: string };
  accept?: (source: {
    type?: unknown;
    manager?: { dragOperation: { activatorEvent: Event | null } };
  }) => boolean;
};

let captured_options: DroppableOptions | undefined;
vi.mock("@dnd-kit/react", () => ({
  useDroppable: (options: DroppableOptions) => {
    captured_options = options;
    return { ref: vi.fn(), isDropTarget: false };
  },
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("ModelCategoryCard", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    captured_options = undefined;
  });

  it("卡片容器仅承接同组指针拖拽，排除异组与键盘排序", async () => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);

    await act(async () =>
      root!.render(
        <ModelCategoryCard group="llm_user" drag_disabled={false}>
          <span>child</span>
        </ModelCategoryCard>,
      ),
    );

    expect(captured_options?.disabled).toBe(false);
    expect(captured_options?.data).toEqual({ group: "llm_user" });
    const accept = captured_options!.accept!;
    expect(
      accept({
        type: "llm_user",
        manager: { dragOperation: { activatorEvent: new MouseEvent("pointerdown") } },
      }),
    ).toBe(true);
    expect(
      accept({
        type: "llm_preset",
        manager: { dragOperation: { activatorEvent: new MouseEvent("pointerdown") } },
      }),
    ).toBe(false);
    expect(
      accept({
        type: "llm_user",
        manager: { dragOperation: { activatorEvent: new KeyboardEvent("keydown") } },
      }),
    ).toBe(false);

    await act(async () =>
      root!.render(
        <ModelCategoryCard group="llm_user" drag_disabled={true}>
          <span>child</span>
        </ModelCategoryCard>,
      ),
    );
    expect(captured_options?.disabled).toBe(true);
  });
});
