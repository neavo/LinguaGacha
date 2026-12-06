import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LevelOptions } from "./level-options";

vi.mock("@frontend/widgets/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
  TooltipContent: ({ children }: { children: ReactNode }) => <aside>{children}</aside>,
}));

it("默认项排在最后并附说明，唯一选项不显示分隔线", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (levels: string[]) =>
    act(async () =>
      root.render(
        <LevelOptions
          levels={levels}
          separator={<hr />}
          default_hint="default hint"
          item={(level) => <button>{level}</button>}
        />,
      ),
    );
  try {
    await render(["DEFAULT", "HIGH", "LOW"]);
    expect(
      Array.from(container.children, (node) => (node.tagName === "HR" ? "|" : node.textContent)),
    ).toEqual(["HIGH", "LOW", "|", "DEFAULT", "default hint"]);
    await render(["DEFAULT"]);
    expect(container.querySelector("hr")).toBeNull();
    expect(container.querySelector("aside")?.textContent).toBe("default hint");
  } finally {
    await act(async () => root.unmount());
  }
});
