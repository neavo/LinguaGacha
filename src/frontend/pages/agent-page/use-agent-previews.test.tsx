import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentPreviews } from "./use-agent-previews";
import type { AgentFile } from "@shared/agent-workspace-file";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  toast: vi.fn(),
  saved: null as unknown,
  get: (): unknown => mocks.saved,
  set: (_key: string, value: unknown): void => {
    mocks.saved = value;
  },
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.api }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (k: string) => k }),
}));
vi.mock("@frontend/app/session/project-session-ui-state-context", () => ({
  useProjectSessionUiState: () => ({ get_page_ui_state: mocks.get, set_page_ui_state: mocks.set }),
}));

let root: Root;
let state: ReturnType<typeof useAgentPreviews>;

function Harness({ session }: { session: string }) {
  state = useAgentPreviews(session);
  return null;
}

const make_doc = (path: string, name = "报告"): AgentFile => ({
  path,
  name,
  kind: "file",
  preview: "markdown",
});

async function render(session = "session"): Promise<void> {
  await act(async () =>
    root.render(
      <StrictMode>
        <Harness key={session} session={session} />
      </StrictMode>,
    ),
  );
}

beforeEach(() => {
  mocks.api.mockReset().mockImplementation(async (_r, b) => make_doc(b.path));
  mocks.toast.mockClear();
  mocks.saved = null;
  root = createRoot(window.document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
});

it("直接打开与重复激活更新锚点，关闭恢复滚动回零并按用户选中恢复阅读位置", async () => {
  mocks.saved = {
    chat_id: "session",
    paths: ["work/a.md"],
    selected: "work/a.md",
    scroll: { "work/a.md": 160 },
  };
  const defer = Promise.withResolvers<AgentFile>();
  mocks.api.mockReturnValueOnce(defer.promise);
  await render();
  await act(async () => state.select(null));
  await act(async () => defer.resolve(make_doc("work/a.md")));
  expect(state.selected).toBeNull();
  expect(state.documents[0]!.initial_scroll_top).toBe(160);

  const first_act = state.documents[0]!.activation;
  await act(async () => state.open_file("work/b.md", make_doc("work/b.md")));
  await act(async () => state.open_file("work/a.md#second", make_doc("work/a.md", "更新")));
  expect(state.documents[0]).toMatchObject({ name: "更新", anchor: "second" });
  expect(state.documents[0]!.activation).toBeGreaterThan(first_act);

  await act(async () => state.close("work/a.md"));
  expect(state.selected).toBe("work/b.md");
  await act(async () => state.open_file("work/a.md", make_doc("work/a.md")));
  expect(state.documents.find((d) => d.path === "work/a.md")!.initial_scroll_top).toBe(0);
});

it.each(["close", "reset"] as const)("恢复期间 %s 使迟到描述失效", async (action) => {
  mocks.saved = {
    chat_id: "session",
    paths: ["work/a.md", "work/b.md"],
    selected: "work/a.md",
    scroll: {},
  };
  const pending = new Map<string, (f: AgentFile) => void>();
  mocks.api.mockImplementation(
    (_r, b) => new Promise<AgentFile>((res) => pending.set(b.path, res)),
  );
  await render();

  if (action === "close") {
    await act(async () => state.open_file("work/a.md", make_doc("work/a.md")));
    await act(async () => state.close("work/a.md"));
  } else {
    await render("next-session");
  }
  await act(async () => {
    for (const [p, res] of pending) res(make_doc(p));
  });
  expect(state.documents.map((f) => f.path)).toEqual(action === "close" ? ["work/b.md"] : []);
  expect(state.selected).toBeNull();
  expect(mocks.toast).not.toHaveBeenCalled();
});
