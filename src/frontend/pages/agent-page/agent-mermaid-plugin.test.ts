import { expect, it, vi } from "vitest";

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (id: string) => ({
    svg: `<svg id="${id}"><style>#${id}{color:red}</style></svg>`,
  })),
  create: vi.fn(),
}));

vi.mock("@streamdown/mermaid", () => ({
  createMermaidPlugin: mermaid.create.mockImplementation(() => ({
    getMermaid: () => ({ initialize: mermaid.initialize, render: mermaid.render }),
  })),
}));

import { get_agent_mermaid_plugin } from "./agent-mermaid-plugin";

it("同一外观复用图表 SVG，并为每个挂载点替换内部身份", async () => {
  const plugin = get_agent_mermaid_plugin("light", "normal");
  const renderer = plugin.getMermaid();

  const first = await renderer.render("diagram-first", "flowchart LR\nA --> B");
  const second = await renderer.render("diagram-second", "flowchart LR\nA --> B");

  expect(mermaid.render).toHaveBeenCalledOnce();
  expect(first.svg).toContain("diagram-first");
  expect(second.svg).toContain("diagram-second");
  expect(second.svg).not.toContain("diagram-first");

  await get_agent_mermaid_plugin("dark", "normal")
    .getMermaid()
    .render("diagram-dark", "flowchart LR\nA --> B");
  expect(mermaid.render).toHaveBeenCalledTimes(2);
});
