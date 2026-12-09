import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRunOutputSnapshot, AgentToolEntry } from "@shared/agent";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import * as tool_payload from "./agent-tool-payload";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${Object.values(params).join(",")}` : key,
  }),
}));

const run_output = vi.hoisted(() => ({ current: null as AgentRunOutputSnapshot }));
const chat_id_state = vi.hoisted(() => ({ current: "chat:1" as string | null }));
const api_blob_mock = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/session/agent/agent-chat-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/session/agent/agent-chat-context")>()),
  useAgentChatId: () => chat_id_state.current,
  useAgentRunOutput: () => run_output.current,
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_blob: api_blob_mock }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: vi.fn() }));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

import { AgentToolDetailDialog } from "./agent-tool-detail-dialog";

const tool_running = (toolName: string, input: string): AgentToolEntry => ({
  kind: "tool_call",
  endedAt: null,
  id: "tool-1",
  toolName,
  input,
  imageCount: 0,
  status: "running",
  output: null,
  createdAt: 1,
});

const tool_success = (
  toolName: string,
  input: string,
  output: string | string[],
  imageCount = 0,
): AgentToolEntry & { status: "success"; output: string[] } => ({
  kind: "tool_call",
  endedAt: null,
  id: "tool-1",
  toolName,
  input,
  imageCount,
  status: "success",
  output: Array.isArray(output) ? output : [output],
  createdAt: 1,
});

describe("AgentToolDetailDialog", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    run_output.current = null;
    chat_id_state.current = "chat:1";
    api_blob_mock.mockReset();
    vi.restoreAllMocks();
  });

  async function render_dialog(entry: AgentToolEntry): Promise<void> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <AgentToolDetailDialog entry={entry} on_close={vi.fn()} />
        </TooltipProvider>,
      ),
    );
  }

  const find_tab = (label: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (t) => t.textContent === label,
    )!;

  it("运行中默认显示输入（含脚本高亮与双路实时日志），同 id 完成后保留当前面板，完成工具默认挂载输出", async () => {
    run_output.current = {
      entryId: "tool-1",
      stdout: "第一行\n第二行\n",
      stderr: "警告\n",
      line: "第二行",
    };
    const script_input = JSON.stringify({ script: "const a = 1;", timeout_seconds: 1800 });
    await render_dialog(tool_running("workspace_run", script_input));

    expect(find_tab("agent_page.tool.input").hasAttribute("data-active")).toBe(true);
    const input_el = document.body.querySelector<HTMLElement>(
      '.cm-content[aria-label="agent_page.tool.input"]',
    )!;
    expect(input_el.querySelector(".cm-viewer-keyword")?.textContent).toBe("const");
    expect(input_el.textContent).toContain('"timeout_seconds": 1800');

    // 切输出看运行中 stdout/stderr
    await act(async () => find_tab("agent_page.tool.output").click());
    const out_el = document.body.querySelector('.cm-content[aria-label="agent_page.tool.output"]')!;
    expect(out_el.textContent).toContain("第二行");
    expect(out_el.textContent).toContain("警告");

    // 切回输入并在同 id 完成后不抢切面板
    await act(async () => find_tab("agent_page.tool.input").click());
    await render_dialog(tool_success("workspace_run", script_input, ["完成🌸\n", '{"first":1}']));
    expect(find_tab("agent_page.tool.input").hasAttribute("data-active")).toBe(true);

    // 切输出验证多块混合纯文本与 JSON 高亮
    await act(async () => find_tab("agent_page.tool.output").click());
    expect(
      document.body.querySelector('.cm-content[aria-label="agent_page.tool.output"]')?.textContent,
    ).toContain('"first": 1');
    expect(document.body.querySelectorAll(".cm-editor")).toHaveLength(1);
  });

  it("隐藏输出延迟格式化并在重渲染和往返切换时复用文档，载荷变更时重算", async () => {
    const spy = vi.spyOn(tool_payload, "format_agent_tool_payload");
    await render_dialog(tool_running("read_skill", '{"name":"sample","path":"aaa/bbb.md"}'));
    expect(document.body.querySelector(".agent-tool-detail__identity h2")?.textContent).toBe(
      "read_skill · sample\\aaa\\bbb.md",
    );

    const entry = tool_success("read_skill", '{"name":"sample","path":"aaa/bbb.md"}', '{"a":1}');
    await render_dialog(entry);
    expect(spy).toHaveBeenCalledTimes(1);

    await act(async () => find_tab("agent_page.tool.output").click());
    expect(spy).toHaveBeenCalledTimes(2);
    const out_dom = document.body.querySelector('.cm-content[aria-label="agent_page.tool.output"]');

    await render_dialog({ ...entry });
    expect(document.body.querySelector('.cm-content[aria-label="agent_page.tool.output"]')).toBe(
      out_dom,
    );
    await act(async () => find_tab("agent_page.tool.input").click());
    await act(async () => find_tab("agent_page.tool.output").click());
    expect(spy).toHaveBeenCalledTimes(2);

    await render_dialog({ ...entry, output: ['{"new":2}'] });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("图片标签按需读取并释放旧图，切换会话后重置回输出标签", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:detail-img");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    api_blob_mock.mockResolvedValue(new Blob(["image"], { type: "image/png" }));

    const entry = tool_success("workspace_run", "{}", "完成", 2);
    await render_dialog(entry);
    const tabs = [...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(4);
    expect(api_blob_mock).not.toHaveBeenCalled();

    await act(async () => tabs[2]!.click());
    await act(async () => tabs[3]!.click());
    expect(
      api_blob_mock.mock.calls.map(([u]) =>
        new URL(u, "http://localhost").searchParams.get("index"),
      ),
    ).toEqual(["0", "1"]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:detail-img");

    chat_id_state.current = "chat:2";
    await render_dialog(entry);
    expect(document.body.querySelector(".agent-tool-image")).toBeNull();
    expect(document.body.querySelector('[role="tab"][data-active]')?.textContent).toBe(
      "agent_page.tool.output",
    );
  });
});
