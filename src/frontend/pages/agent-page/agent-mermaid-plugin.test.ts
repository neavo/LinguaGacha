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

it("同一外观复用图表 SVG 并替换内部身份，外观变化或单次配置不串用缓存", async () => {
  const plugin = get_agent_mermaid_plugin("light", "normal");
  const renderer = plugin.getMermaid();

  const first = await renderer.render("diagram-first", "flowchart LR\nA --> B");
  const second = await renderer.render("diagram-second", "flowchart LR\nA --> B");

  expect(mermaid.render).toHaveBeenCalledOnce();
  expect(first.svg).toContain("diagram-first");
  expect(second.svg).toContain("diagram-second");
  expect(second.svg).not.toContain("diagram-first");
  // 未注入根字号变量时不产出非法 NaNpx。
  expect(mermaid.create.mock.calls[0]?.[0]?.config?.themeVariables?.fontSize).toBeUndefined();

  await plugin.getMermaid({ theme: "forest" }).render("diagram-custom", "flowchart LR\nA --> B");
  expect(mermaid.render).toHaveBeenCalledTimes(2);
  // 单次自定义配置不能污染后续默认调用。
  await plugin.getMermaid().render("diagram-third", "flowchart LR\nA --> B");
  expect(mermaid.render).toHaveBeenCalledTimes(2);

  await get_agent_mermaid_plugin("dark", "normal")
    .getMermaid()
    .render("diagram-dark", "flowchart LR\nA --> B");
  expect(mermaid.render).toHaveBeenCalledTimes(3);
});
