import {
  ProjectLifecycleContext,
  type ProjectLifecycle,
} from "@frontend/app/session/project-lifecycle/project-lifecycle-context";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { AgentTimelineStore } from "@frontend/app/session/agent/agent-timeline-store";
import type { AgentInputRequest } from "@frontend/app/navigation/types";
import { AgentInputDraft } from "@frontend/app/session/agent/agent-input-draft";
import { api_upload } from "@frontend/app/desktop/desktop-api";
import { uploaded_file } from "../../../test/agent-upload-fixture";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { format_agent_translation_steps } from "@shared/agent-input-steps";
import { find_agent_reference_ranges } from "@shared/agent-reference";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import type { ModelThinkingLevel } from "@domain/model";
import {
  AGENT_INPUT_QUEUE_LIMIT,
  type AgentEntry,
  type AgentEntryStatus,
  type AgentSkillSnapshot,
} from "@shared/agent";
import type {
  AgentChatActions,
  AgentChatStore,
  AgentControlsSlice,
  AgentInputState,
  AgentQueueSlice,
  AgentSkillsSlice,
} from "@frontend/app/session/agent/agent-chat-store";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import type { AgentSubagentSnapshot } from "@shared/agent-subagent";

type AgentPageState = { entries: AgentEntry[] } & AgentControlsSlice &
  AgentQueueSlice &
  AgentSkillsSlice &
  AgentChatActions & { input: AgentInputState };

const project_state = vi.hoisted(() => ({
  active_project: undefined as
    | { snapshot: { projectId: string; temporary: boolean; file_count: number } }
    | undefined,
  settings: { source_language: "JA", target_language: "ZH", mtool_optimizer_enable: true },
}));
const navigation = vi.hoisted(() => ({
  agent_input_request: null as AgentInputRequest | null,
  clear_agent_input_request: vi.fn(),
  navigate_to_route: vi.fn(),
}));
const page_state = vi.hoisted(() => ({ current: {} as AgentPageState }));
const runtime_state = vi.hoisted(() => ({
  current: { revision: 0, owner: null as "batch_translation" | "agent" | "model_test" | null },
}));
const push_toast = vi.hoisted(() => vi.fn());
const api_fetch_mock = vi.hoisted(() =>
  vi.fn<(path: string, body?: Record<string, unknown>) => Promise<unknown>>(),
);
const read_reference_skills = vi.hoisted(() => vi.fn<() => Promise<AgentSkillSnapshot[]>>());
const model_thinking_state = vi.hoisted(() => ({
  thinking_level: "OFF" as ModelThinkingLevel,
  available_thinking_levels: [] as ModelThinkingLevel[],
}));
const model_selection_commands = vi.hoisted(() => ({ select_model: vi.fn(async () => undefined) }));
const translate_fn = vi.hoisted(
  () => (key: string, params?: Record<string, string>) =>
    params ? `${key}:${Object.values(params).join(",")}` : key,
);

vi.mock("./use-agent-mention-files", () => ({
  useAgentMentionFiles: () => ({ files: [], status: "idle" }),
}));
vi.mock("@frontend/app/session/batch-task/batch-task-session-context", () => ({
  useBatchTaskSession: () => ({ metrics: { kind: null } }),
}));
vi.mock("@frontend/app/navigation/navigation-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/navigation/navigation-context")>()),
  useAppNavigation: () => navigation,
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: (path: string, body?: Record<string, unknown>) =>
    path === "/api/agent/skills" ? read_reference_skills() : api_fetch_mock(path, body),
  api_blob: async () => new Blob([], { type: "image/png" }),
  api_upload: async (_path: string, file: File) => uploaded_file(`webp-${file.name}`),
}));
vi.mock("@frontend/app/session/agent/agent-chat-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/session/agent/agent-chat-context")>()),
  useAgentTokenSpeed: () => null,
  useAgentRunOutput: () => null,
  useAgentTimeline: () => read_test_timeline().read(),
  useAgentEntry: (id: string | null) => read_test_timeline().entry(id),
  useAgentRound: (id: string) => ({
    entryIds: read_test_timeline().round(id),
    latestAssistantId: read_test_timeline().latest_assistant(id),
  }),
  useAgentControls: (): AgentControlsSlice => page_state.current,
  useAgentQueue: () => ({ inputQueue: page_state.current.inputQueue }),
  useAgentSkills: () => ({ skills: page_state.current.skills }),
  useAgentInput: () => page_state.current.input,
  useAgentQuestionCountdown: () => null,
  useAgentChatActions: () => page_state.current,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => runtime_state.current,
  useDesktopState: () => ({
    active_project: project_state.active_project,
    project_snapshot: project_state,
    settings_snapshot: { recent_projects: [] },
  }),
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast,
  push_toast,
}));
vi.mock("@frontend/features/model-selection/use-model-selection", async (import_original) => {
  const actual =
    await import_original<
      typeof import("@frontend/features/model-selection/use-model-selection")
    >();
  return {
    ...actual,
    useModelSelection: () => ({
      snapshot: {
        search_models: [
          { id: "deepseek" as const, name: "DeepSeek", icon: null, configured: true },
        ],
        model_selection: {
          agent: "agent",
          agent_batch_translation: null,
          agent_search: "deepseek" as const,
          agent_media: null,
        },
        providers: [
          {
            id: "prov-agent",
            provider_id: "openai",
            group: "llm_user" as const,
            name: "Agent Provider",
            icon: null,
          },
          {
            id: "antigravity",
            provider_id: "antigravity",
            group: "llm_preset" as const,
            name: "Antigravity",
            icon: null,
          },
        ],
        models: [
          {
            id: "agent",
            provider_id: "prov-agent",
            provider: "openai",
            provider_name: "Agent Provider",
            group: "llm_user" as const,
            model_id: "Agent Model",
            agent_limits: { context_window: 288_000, max_output_tokens: 32_000 },
            thinking_level: model_thinking_state.thinking_level,
            available_thinking_levels: model_thinking_state.available_thinking_levels,
          },
          {
            id: "ag-1",
            provider_id: "antigravity",
            provider: "antigravity",
            provider_name: "Antigravity",
            group: "llm_preset" as const,
            model_id: "Antigravity Model",
            agent_limits: { context_window: 200_000, max_output_tokens: 32_000 },
            thinking_level: "OFF" as const,
            available_thinking_levels: ["OFF", "HIGH"] as ModelThinkingLevel[],
          },
        ],
      },
      loading: false,
      updating: false,
      select_model: model_selection_commands.select_model,
    }),
  };
});
vi.mock("@frontend/app/session/project-translation-stats-context", () => ({
  useProjectTranslationStats: () => null,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ locale: "zh-CN", t: translate_fn }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

import {
  is_antigravity_risk_open,
  settle_antigravity_risk,
} from "@frontend/features/model-selection/antigravity-risk";
import { AgentConversation } from "./agent-conversation";

const resize_observers = new Set<TestResizeObserver>();
class TestResizeObserver implements ResizeObserver {
  private readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {
    resize_observers.add(this);
  }
  observe(t: Element): void {
    this.targets.add(t);
  }
  unobserve(t: Element): void {
    this.targets.delete(t);
  }
  disconnect(): void {
    resize_observers.delete(this);
  }
  notify(): void {
    this.callback([], this);
  }
}

const lifecycle: ProjectLifecycle = {
  busy: false,
  previewing_project: false,
  request_create: vi.fn(),
  save_temporary_project: vi.fn(async () => null),
  request_open: vi.fn(),
  remove_recent_project: vi.fn(),
  request_close: vi.fn(),
  request_rename: vi.fn(),
};

const user_entry = (
  id: string,
  text: string,
  status: AgentEntryStatus = "success",
  createdAt = 0,
  endedAt: number | null = 1,
): AgentEntry => ({
  kind: "user_message",
  id,
  delivery: "round",
  averageTokensPerSecond: null,
  text,
  status,
  createdAt,
  endedAt,
});

const assistant_entry = (
  id: string,
  text: string,
  status: AgentEntryStatus = "success",
  createdAt = 1,
): AgentEntry => ({
  kind: "assistant_message",
  id,
  parts: [{ kind: "text", text }],
  status,
  createdAt,
});

function build_state(overrides: Partial<AgentPageState> = {}): AgentPageState {
  return {
    state: "idle",
    model: null,
    pendingQuestion: null,
    completedRound: null,
    entries: [user_entry("user-1", "开始"), assistant_entry("assistant-1", "**变更方案**")],
    skills: [],
    inputQueue: { paused: false, canSendNow: false, items: [] },
    doing: null,
    context: { tokens: null, compactable: false },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    transport: "ready",
    command: null,
    input: {
      revision: 0,
      draft: new AgentInputDraft(api_upload),
      read_history: () => [],
      replace_history: vi.fn(),
    },
    send: vi.fn(async () => undefined),
    forkRound: vi.fn(async () => undefined),
    reviseRound: vi.fn(async () => undefined),
    updateQueuedMessage: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    reorderQueuedMessages: vi.fn(async () => undefined),
    sendQueuedMessage: vi.fn(async () => undefined),
    continue: vi.fn(async () => undefined),
    compactContext: vi.fn(async () => undefined),
    selectModel: vi.fn(async () => undefined),
    reset: vi.fn(async () => undefined),
    stop: vi.fn(),
    resolveQuestion: vi.fn(async () => undefined),
    setQuestionFocused: vi.fn(),
    reconnect: vi.fn(),
    ...overrides,
  };
}

const test_timeline = new AgentTimelineStore();
let test_timeline_entries: readonly AgentEntry[] | undefined;
function read_test_timeline(): AgentTimelineStore {
  if (test_timeline_entries !== page_state.current.entries) {
    test_timeline_entries = page_state.current.entries;
    test_timeline.replace(test_timeline_entries);
  }
  return test_timeline;
}

describe("AgentConversation", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.mocked(lifecycle.save_temporary_project).mockReset().mockResolvedValue(null);
    vi.mocked(lifecycle.request_open).mockClear();
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({
        methods: {
          getPathForFile: (f: File) => (f.name === "shot.png" ? "" : `E:/資料/${f.name}`),
        },
      }),
    );
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    resize_observers.clear();
    runtime_state.current = { revision: 0, owner: null };
    push_toast.mockReset();
    api_fetch_mock.mockReset().mockResolvedValue({});
    read_reference_skills.mockReset().mockResolvedValue([]);
    navigation.agent_input_request = null;
    navigation.clear_agent_input_request.mockReset();
    model_thinking_state.thinking_level = "OFF";
    model_thinking_state.available_thinking_levels = [];
    model_selection_commands.select_model.mockClear();
    project_state.active_project = undefined;
  });

  afterEach(async () => {
    settle_antigravity_risk(false);
    await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    resize_observers.clear();
    vi.unstubAllGlobals();
  });

  async function render_page(
    overrides: Partial<AgentPageState> = {},
    active = true,
    extra: {
      active_subagent_id?: string | null;
      chat_store?: AgentChatStore | null;
      lifecycle?: ProjectLifecycle;
    } = {},
  ): Promise<HTMLDivElement> {
    const prev_input = root ? page_state.current.input : undefined;
    page_state.current = build_state(overrides);
    page_state.current.input = overrides.input ?? prev_input ?? page_state.current.input;
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <StrictMode>
          <TooltipProvider>
            <AgentChatStoreContext value={extra.chat_store ?? null}>
              <ProjectLifecycleContext value={extra.lifecycle ?? lifecycle}>
                <AgentConversation
                  active={active}
                  active_subagent_id={extra.active_subagent_id ?? null}
                />
              </ProjectLifecycleContext>
            </AgentChatStoreContext>
          </TooltipProvider>
        </StrictMode>,
      ),
    );
    return container;
  }

  const get_editor = (el: HTMLElement) =>
    EditorView.findFromDOM(el.querySelector<HTMLElement>(".cm-content")!)!;
  const get_btn = (el: HTMLElement, label: string) =>
    el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const portal_btn = (slot: "primary-action" | "cancel") =>
    document.body.querySelector<HTMLButtonElement>(
      `[data-slot="alert-dialog-content"] [data-slot="alert-dialog-${slot}"]`,
    )!;
  const drop_files = async (target: Element, ...names: string[]) => {
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", {
      value: { types: ["Files"], files: names.map((n) => new File([], n)) },
    });
    await act(async () => target.dispatchEvent(e));
  };
  /** 从指定表单所在区域选择文件，区分主输入和原位编辑。 */
  const pick_files = async (root_el: Element, ...names: string[]) => {
    const input = root_el.querySelector<HTMLInputElement>(".agent-composer__file-input")!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: names.map((n) => new File([], n)),
    });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  };

  it("粘贴本机文件时忽略附带文本并去重，混入截图时整批按引用和附件处理", async () => {
    project_state.active_project = {
      snapshot: { projectId: "temp", temporary: true, file_count: 0 },
    };
    const { input } = build_state();
    const view = await render_page({ input, entries: [] });

    // 从实际接收粘贴的编辑区派发，让 CodeMirror 也能读到剪贴板文本。
    async function paste(...names: string[]): Promise<void> {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          types: ["Files", "text/plain"],
          files: names.map((name) => new File([], name)),
          getData: () => "clipboard text",
        },
      });
      await act(async () => get_editor(view).contentDOM.dispatchEvent(event));
    }

    await paste("book.txt", "book.txt");
    expect(input.draft.read().text).toContain("app.agent_input.import_sources");
    expect(input.draft.read().text.match(/@file\(/gu)).toHaveLength(1);

    await act(async () => input.draft.clear());
    await paste("book.txt", "shot.png");
    expect(input.draft.read().text.trim()).toBe(
      '@file("E:/資料/book.txt") @image("uploads/webp-shot.png.png")',
    );
  });

  it("无文件工程在空会话下预填素材指令，已有文件或已开对话按普通文件插入", async () => {
    project_state.active_project = {
      snapshot: { projectId: "formal-empty", temporary: false, file_count: 0 },
    };
    const { input } = build_state();
    const view = await render_page({ input, entries: [] });

    expect(view.querySelector(".cm-placeholder")?.textContent).toBe(
      "agent_page.input.empty_project_placeholder",
    );

    await pick_files(view, "comic.png");
    expect(input.draft.read().text).toContain("app.agent_input.import_sources");
    expect(input.draft.read().text).toContain('@file("E:/資料/comic.png")');
    expect(lifecycle.save_temporary_project).not.toHaveBeenCalled();

    await drop_files(get_editor(view).contentDOM, "extra.png");
    expect(input.draft.read().text).toContain('@image("uploads/webp-extra.png.png")');

    // 拖入编辑区也应由整页接收，局部接收会绕过预填。
    await act(async () => input.draft.clear());
    await drop_files(get_editor(view).contentDOM, "script.txt");
    expect(input.draft.read().text).toContain("app.agent_input.import_sources");

    // 已有工程文件时（哪怕仍是临时工程）不再提示空工程，也不触发预置翻译指令。
    project_state.active_project = {
      snapshot: { projectId: "temp-filled", temporary: true, file_count: 1 },
    };
    await act(async () => input.draft.clear());
    await render_page({ input, entries: [] });
    expect(view.querySelector(".cm-placeholder")?.textContent).toBe("agent_page.input.placeholder");
    await drop_files(get_editor(view).contentDOM, "note.txt");
    expect(input.draft.read().text.trim()).toBe('@file("E:/資料/note.txt")');

    // 已开始对话后，即使工程尚无文件也不再触发预置翻译指令。
    project_state.active_project = {
      snapshot: { projectId: "formal-empty", temporary: false, file_count: 0 },
    };
    await act(async () => input.draft.clear());
    await render_page({ input });
    expect(view.querySelector(".cm-placeholder")?.textContent).toBe("agent_page.input.placeholder");
    await drop_files(get_editor(view).contentDOM, "ref.txt");
    expect(input.draft.read().text.trim()).toBe('@file("E:/資料/ref.txt")');
  });

  it("选择或拖入单个工程文件交由常驻打开流程且不写入草稿", async () => {
    const { input } = build_state();
    const view = await render_page({ input });
    await pick_files(view, "已有工程.LG");
    expect(lifecycle.request_open).toHaveBeenCalledExactlyOnceWith("E:/資料/已有工程.LG");
    expect(input.draft.read().text).toBe("");
  });

  it("导航请求等待恢复与输入锁释放后转交选区并仅消费一次；隐藏再显示保活编辑器与选区", async () => {
    const input = build_state().input;
    input.draft.write("原草稿");
    const text = "导入：[路径]";
    navigation.agent_input_request = { text, selection: { from: 3, to: text.length } };

    // restoring 和 command 锁定期间不消费
    const view = await render_page({ input, transport: "restoring", command: "send" });
    expect(navigation.clear_agent_input_request).not.toHaveBeenCalled();

    // 传输恢复后，工程预览仍需阻止编辑器和导航预填写入草稿。
    await render_page({ input }, true, { lifecycle: { ...lifecycle, previewing_project: true } });
    expect(get_editor(view).state.readOnly).toBe(true);
    expect(input.draft.read().text).toBe("原草稿");
    expect(navigation.clear_agent_input_request).not.toHaveBeenCalled();

    await render_page({ input, transport: "ready", command: null });
    const editor = get_editor(view);
    expect(editor.state.readOnly).toBe(false);
    expect(
      editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to),
    ).toBe("[路径]");
    expect(navigation.clear_agent_input_request).toHaveBeenCalledOnce();

    // 隐藏期间不拦截快捷键，切回保留同一 EditorView 与选区
    await render_page({ input }, false);
    const ev = new KeyboardEvent("keydown", {
      key: "e",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);

    await render_page({ input }, true);
    expect(get_editor(view)).toBe(editor);
    expect(
      editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to),
    ).toBe("[路径]");
  });

  it("空会话建议仅写入草稿；导出换轮关闭旧点星弹窗", async () => {
    // 1. 空会话建议写入草稿而不直接发送，全自动翻译建议填入四步流程
    const send = vi.fn(async () => undefined);
    const { input } = build_state();
    const view = await render_page({ input, entries: [], send });
    const suggestions = [...view.querySelectorAll<HTMLButtonElement>(".agent-page__suggestion")];
    const auto_translate = suggestions.at(-1)!;
    await act(async () => auto_translate.click());
    expect(send).not.toHaveBeenCalled();
    expect(input.draft.read().text).toBe(format_agent_translation_steps(translate_fn));

    await act(async () => input.draft.clear());
    const suggestion = suggestions[0]!;
    const text = suggestion.textContent!.trim();
    await act(async () => suggestion.click());
    expect(send).not.toHaveBeenCalled();
    await act(async () => get_btn(view, "agent_page.action.send").click());
    expect(send).toHaveBeenCalledWith({ text });

    // 2. 导出换轮关闭上一轮点星弹窗
    await render_page({ completedRound: { roundId: "e1", exported: true } });
    await act(async () =>
      view.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!.click(),
    );
    expect(document.querySelector('[data-slot="alert-dialog-content"][data-open]')).not.toBeNull();
    await render_page({ completedRound: { roundId: "e2", exported: true } });
    expect(document.querySelector('[data-slot="alert-dialog-content"][data-open]')).toBeNull();
  });

  it("关闭思考时确认首条发送和对话切换，重复点选当前模型保留原等级", async () => {
    model_thinking_state.thinking_level = "OFF";
    model_thinking_state.available_thinking_levels = ["OFF", "HIGH"];
    const send = vi.fn(async () => undefined);

    // 1. 空会话首条发送 -> 取消保留草稿，确认发送
    const view = await render_page({ entries: [], send });
    const editor = get_editor(view);
    await act(async () => editor.dispatch({ changes: { from: 0, insert: "首条任务" } }));
    await act(async () => get_btn(view, "agent_page.action.send").click());
    expect(send).not.toHaveBeenCalled();
    await act(async () => portal_btn("cancel").click());
    expect(editor.state.doc.toString()).toBe("首条任务");
    await act(async () => get_btn(view, "agent_page.action.send").click());
    await act(async () => portal_btn("primary-action").click());
    expect(send).toHaveBeenCalledWith({ text: "首条任务" });

    // 2. 能力变化只校正生效等级。重复点击当前模型保留原绑定，显式关闭思考才确认写入。
    const open_agent_model_trigger = async () => {
      await act(async () =>
        view
          .querySelector<HTMLButtonElement>('button[aria-label^="app.model.selection.label"]')!
          .click(),
      );
      await act(async () =>
        [...document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')]
          .find((i) => i.textContent?.includes("Agent Provider"))!
          .click(),
      );
      return [
        ...document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
      ].find((i) => i.textContent === "Agent Model")!;
    };
    const select_agent_off = async () => {
      const model = await open_agent_model_trigger();
      await act(async () =>
        model.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })),
      );
      await act(async () =>
        [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
          .find((i) => i.textContent?.trim() === "app.model.thinking_level.off")!
          .click(),
      );
    };

    model_thinking_state.available_thinking_levels = ["DEFAULT", "OFF", "LOW", "MEDIUM"];
    const selectModel = vi.fn(async () => undefined);
    await render_page({
      send,
      selectModel,
      model: { id: "agent", thinkingLevel: "HIGH" },
    });
    const trigger = view.querySelector('button[aria-label^="app.model.selection.label"]');
    expect(trigger?.textContent).toContain("app.model.thinking_level.medium");
    const current_model = await open_agent_model_trigger();
    await act(async () => current_model.click());
    expect(selectModel).not.toHaveBeenCalled();
    expect(model_selection_commands.select_model).not.toHaveBeenCalled();

    model_thinking_state.thinking_level = "HIGH";
    model_thinking_state.available_thinking_levels = ["OFF", "HIGH"];
    await render_page({
      send,
      selectModel,
      model: { id: "agent", thinkingLevel: "HIGH" },
    });
    await select_agent_off();
    expect(selectModel).not.toHaveBeenCalled();
    expect(model_selection_commands.select_model).not.toHaveBeenCalled();
    await act(async () => portal_btn("primary-action").click());
    expect(selectModel).toHaveBeenCalledWith({
      entry_id: "agent",
      thinking_level: "OFF",
    });
    expect(model_selection_commands.select_model).not.toHaveBeenCalled();

    // 2.5 已有对话切入关闭思考的 Antigravity：先关闭思考提示框再弹反重力确认，取消不写入、确认才写入。
    const select_antigravity = async () => {
      await act(async () =>
        view
          .querySelector<HTMLButtonElement>('button[aria-label^="app.model.selection.label"]')!
          .click(),
      );
      await act(async () =>
        [...document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')]
          .find((i) => i.textContent?.includes("Antigravity"))!
          .click(),
      );
      await act(async () =>
        [...document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]')]
          .find((i) => i.textContent === "Antigravity Model")!
          .click(),
      );
    };
    selectModel.mockClear();
    await select_antigravity();
    await act(async () => portal_btn("primary-action").click());
    expect(document.body.querySelector('[data-slot="alert-dialog-primary-action"]')).toBeNull();
    expect(is_antigravity_risk_open()).toBe(true);
    await act(async () => settle_antigravity_risk(false));
    expect(selectModel).not.toHaveBeenCalled();

    await select_antigravity();
    await act(async () => portal_btn("primary-action").click());
    await act(async () => settle_antigravity_risk(true));
    expect(selectModel).toHaveBeenCalledWith({ entry_id: "ag-1" });

    // 3. 空对话切换主控模型走全局默认，不触发对话级切模
    selectModel.mockClear();
    await render_page({ entries: [], model: null, selectModel });
    await select_agent_off();
    expect(model_selection_commands.select_model).toHaveBeenCalledWith({
      target: "agent",
      entry_id: "agent",
      thinking_level: "OFF",
    });
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("mention 菜单指令按可用性执行压缩、追加导出或预置路径占位选区", async () => {
    const compactContext = vi.fn(async () => undefined);
    const opts: Partial<AgentPageState> = {
      context: { tokens: 64_000, compactable: true },
      compactContext,
    };
    const view = await render_page({ ...opts, state: "running" });
    const editor = get_editor(view);
    const open_cmd = async (text: string) => {
      await act(async () =>
        editor.dispatch({
          changes: { from: 0, to: editor.state.doc.length, insert: text },
          selection: EditorSelection.cursor(text.length),
        }),
      );
      return view.querySelector<HTMLButtonElement>(
        '[aria-labelledby="agent-mention-instructions-label"] [role="option"]',
      )!;
    };

    const compact_opt = await open_cmd("@compact");
    expect(compact_opt.disabled).toBe(true);
    await render_page(opts);
    await act(async () => compact_opt.click());
    expect(compactContext).toHaveBeenCalledOnce();

    const export_opt = await open_cmd("已有输入\n@export");
    await act(async () => export_opt.click());
    const exported = editor.state.doc.toString();
    expect(exported.startsWith("已有输入\n")).toBe(true);
    expect(
      find_agent_reference_ranges(exported).some(({ reference }) => reference.kind === "skill"),
    ).toBe(true);

    const update_opt = await open_cmd("@update");
    await act(async () => update_opt.click());
    const { from, to } = editor.state.selection.main;
    expect(editor.state.sliceDoc(from, to)).toBe("app.agent_input.path_placeholder");
  });

  it("连接异常、收尾、apply 期间与满队列均按规则控制提交与重试，失败命令统一弹错", async () => {
    // 1. 恢复失败显示重试入口
    const reconnect = vi.fn();
    const view = await render_page({ transport: "restore_failed", reconnect });
    const retry = [...view.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "app.action.retry",
    )!;
    await act(async () => retry.click());
    expect(reconnect).toHaveBeenCalledOnce();

    // 2. 断线、stopping、workspace_apply、满队列禁用提交
    const editor = get_editor(view);
    await act(async () => editor.dispatch({ changes: { from: 0, insert: "草稿" } }));
    await render_page({ transport: "disconnected" });
    expect(get_btn(view, "agent_page.action.send").disabled).toBe(true);

    await render_page({ state: "stopping" });
    expect(view.querySelector<HTMLButtonElement>(".agent-composer__submit")!.disabled).toBe(true);

    await render_page({
      state: "running",
      inputQueue: {
        paused: false,
        canSendNow: false,
        items: Array.from({ length: AGENT_INPUT_QUEUE_LIMIT }, (_, i) => ({
          id: `q-${i}`,
          text: "m",
          status: "queued" as const,
          createdAt: i,
        })),
      },
    });
    expect(view.querySelector<HTMLButtonElement>(".agent-composer__submit")!.disabled).toBe(true);

    await act(async () =>
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "" } }),
    );
    await render_page({
      state: "running",
      entries: [
        user_entry("u1", "写入", "running", 0, null),
        {
          kind: "tool_call",
          id: "a1",
          toolName: "workspace_apply",
          input: "{}",
          imageCount: 0,
          status: "running",
          output: null,
          createdAt: 1,
          endedAt: null,
        },
      ],
    });
    expect(get_btn(view, "agent_page.action.applying").disabled).toBe(true);

    // 3. 发送与停止失败弹出错误 toast
    const stop = vi.fn(() => Promise.reject(new Error("offline")));
    await render_page({ state: "running", stop });
    await act(async () => {
      get_btn(view, "agent_page.action.stop").click();
      await vi.waitFor(() =>
        expect(push_toast).toHaveBeenCalledWith("agent_page.error.stop", expect.any(Error)),
      );
    });
    const send = vi.fn(() => Promise.reject(new Error("offline")));
    await render_page({ entries: [], send });
    await act(async () => editor.dispatch({ changes: { from: 0, insert: "失败消息" } }));
    await act(async () => {
      get_btn(view, "agent_page.action.send").click();
      await vi.waitFor(() =>
        expect(push_toast).toHaveBeenCalledWith("agent_page.error.send", expect.any(Error)),
      );
    });
  });

  it("跟随最新默认归底、Ctrl+E/上滚切换自由滚动并跨发送与内容替换保持，按钮显式恢复归底", async () => {
    const send = vi.fn(async () => undefined);
    const view = await render_page({ send });
    const conv = view.querySelector<HTMLElement>(".agent-page__conversation")!;
    const scroll = { top: 0, height: 1_000, viewport: 400 };
    Object.defineProperties(conv, {
      scrollHeight: { configurable: true, get: () => scroll.height },
      clientHeight: { configurable: true, get: () => scroll.viewport },
      scrollTop: {
        configurable: true,
        get: () => scroll.top,
        set: (v: number) => {
          scroll.top = Math.max(0, Math.min(v, scroll.height - scroll.viewport));
        },
      },
    });
    const follow_btn = get_btn(view, "agent_page.action.follow_latest");
    const flush_raf = () =>
      act(async () => new Promise<void>((r) => requestAnimationFrame(() => r())));

    await act(async () => resize_observers.forEach((o) => o.notify()));
    await flush_raf();
    expect(scroll.top).toBe(600);
    expect(follow_btn.getAttribute("aria-pressed")).toBe("true");

    // Ctrl+E 退出跟随；再次点击按钮归底恢复
    await act(async () =>
      view.querySelector(".cm-content")!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(follow_btn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => follow_btn.click());
    expect(follow_btn.getAttribute("aria-pressed")).toBe("true");

    // 上滚取消排队跟随，发送与内容替换均保持阅读位置
    scroll.height = 1_200;
    await act(async () => resize_observers.forEach((o) => o.notify()));
    scroll.top = 100;
    await act(async () => conv.dispatchEvent(new Event("scroll")));
    await flush_raf();
    expect(scroll.top).toBe(100);
    expect(follow_btn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => get_editor(view).dispatch({ changes: { from: 0, insert: "继续" } }));
    await act(async () => get_btn(view, "agent_page.action.send").click());
    await render_page({ entries: [user_entry("u-next", "新会话")], send });
    expect(scroll.top).toBe(100);
    expect(follow_btn.getAttribute("aria-pressed")).toBe("false");
  });

  it("提问锁定操作区，后台和离场时忽略 Esc，结束后恢复草稿与焦点", async () => {
    const input: AgentInputState = {
      ...build_state().input,
      draft: new AgentInputDraft(api_upload, { text: '@annotation("需复核", "检查")' }),
    };
    const send = vi.fn(async () => undefined);
    const resolveQuestion = vi.fn(async () => undefined);
    const waiting: Partial<AgentPageState> = {
      input,
      send,
      doing: "核验结果",
      pendingQuestion: {
        id: "question-1",
        question: {
          prompt: "选择处理范围",
          options: [{ id: "all", label: "全部处理" }],
        },
      },
      resolveQuestion,
    };

    const view = await render_page({ input, send, doing: "检查章节" });
    const host = view.querySelector<HTMLElement>(".cm-content")!;
    const editor = EditorView.findFromDOM(host)!;
    await act(async () => {
      editor.dispatch({ changes: { from: 0, insert: "保留草稿" }, selection: { anchor: 2 } });
      host.focus();
    });

    await render_page(waiting);
    expect(view.querySelector(".agent-page__composer-slot")!.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(view.querySelector(".agent-question__prompt"));

    // 后台隐藏时 Esc 不触发取消
    await render_page(waiting, false);
    const escape = () =>
      act(async () =>
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
    await escape();
    expect(resolveQuestion).not.toHaveBeenCalled();

    // 离场过渡中 Esc 不触发，resize 结束离场后恢复草稿、选区与焦点
    await render_page(waiting, true);
    vi.spyOn(
      view.querySelector(".agent-page__bottom-region")!,
      "getBoundingClientRect",
    ).mockReturnValue(new DOMRect(0, 0, 720, 120));
    vi.spyOn(Element.prototype, "animate").mockImplementation(
      () => ({ cancel: vi.fn() }) as unknown as Animation,
    );
    await render_page({ ...waiting, pendingQuestion: null });
    await escape();
    expect(resolveQuestion).not.toHaveBeenCalled();
    await act(async () => window.dispatchEvent(new Event("resize")));

    expect(view.querySelector(".agent-page__composer-slot")!.hasAttribute("inert")).toBe(false);
    expect(editor.state.doc.toString()).toBe('保留草稿@annotation("需复核", "检查")');
    expect(editor.state.selection.main.anchor).toBe(2);
    expect(document.activeElement).toBe(host);
  });

  it("失败轮次继续、压缩重试、暂停队列续跑均正确路由且保留当前草稿", async () => {
    const continue_fn = vi.fn(async () => undefined);
    const compactContext = vi.fn(async () => {
      throw new Error("offline");
    });
    const view = await render_page({
      entries: [
        user_entry("u1", "检查", "error", 0, 1),
        { kind: "context_compaction", createdAt: null, id: "c1", status: "error" },
      ],
      context: { tokens: 64_000, compactable: true },
      continue: continue_fn,
      compactContext,
    });
    await act(async () =>
      get_editor(view).dispatch({ changes: { from: 0, insert: "编辑中的草稿" } }),
    );
    await act(async () => view.querySelector<HTMLButtonElement>(".agent-continue-entry")!.click());
    expect(continue_fn).toHaveBeenCalledOnce();
    expect(get_editor(view).state.doc.toString()).toBe("编辑中的草稿");

    await act(async () =>
      view
        .querySelector<HTMLButtonElement>("button.agent-process-entry:not([aria-haspopup])")!
        .click(),
    );
    expect(push_toast).toHaveBeenCalledWith("agent_page.error.compact", expect.any(Error));

    // 暂停队列支持空继续与带草稿继续
    await act(async () => get_editor(view).dispatch({ changes: { from: 0, to: 6, insert: "" } }));
    await render_page({
      continue: continue_fn,
      inputQueue: {
        paused: true,
        canSendNow: true,
        items: [{ id: "q1", text: "排队", status: "queued", createdAt: 1 }],
      },
    });
    await act(async () => get_btn(view, "agent_page.action.continue").click());
    expect(continue_fn).toHaveBeenLastCalledWith(undefined);
    await act(async () => get_editor(view).dispatch({ changes: { from: 0, insert: "追加" } }));
    await act(async () => get_btn(view, "agent_page.action.continue").click());
    expect(continue_fn).toHaveBeenLastCalledWith({ text: "追加" });
  });

  it("原位编辑隔离拖放、保存输入/输出/队列项并处理失败，分叉确认支持取消与失败保留弹窗", async () => {
    const reviseRound = vi.fn(async () => undefined);
    const updateQueuedMessage = vi.fn(async () => undefined);
    const forkRound = vi.fn(async () => {
      throw new Error("offline");
    });
    const ordinary_input = build_state().input;
    ordinary_input.draft.write("底部草稿");

    const view = await render_page({
      input: ordinary_input,
      reviseRound,
      updateQueuedMessage,
      forkRound,
      inputQueue: {
        paused: false,
        canSendNow: true,
        items: [{ id: "q1", text: "原排队", status: "queued", createdAt: 1 }],
      },
    });

    // 1. 原位编辑 user：隔离外部拖放、内部拖放与选择 .lg 仅写入引用、保存后更新历史
    const user_edit = [
      ...view.querySelectorAll<HTMLButtonElement>(
        ".agent-message-frame--user .agent-message-actions button",
      ),
    ].find((b) => b.textContent === "agent_page.action.edit")!;
    await act(async () => user_edit.click());
    const inline_form = view.querySelector(".agent-composer--inline")!;
    await drop_files(view.querySelector(".agent-page")!, "ignored.png");
    await drop_files(inline_form, "other.lg");
    await pick_files(inline_form, "picked.lg");
    expect(ordinary_input.draft.read().text).toBe("底部草稿");

    reviseRound.mockRejectedValueOnce(new Error("offline"));
    await act(async () =>
      view.querySelector<HTMLButtonElement>(".agent-composer__inline-submit")!.click(),
    );
    await vi.waitFor(() =>
      expect(push_toast).toHaveBeenCalledWith("app.feedback.modify_failed", expect.any(Error)),
    );
    expect(view.querySelector(".agent-composer--inline")).not.toBeNull();

    await act(async () =>
      view.querySelector<HTMLButtonElement>(".agent-composer__inline-submit")!.click(),
    );
    expect(reviseRound).toHaveBeenLastCalledWith(
      "user-1",
      expect.objectContaining({
        text: expect.stringContaining('@file("E:/資料/other.lg") @file("E:/資料/picked.lg")'),
      }),
    );

    // 2. 队列项原位修改
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button[aria-label="agent_page.action.edit"]')!.click(),
    );
    const q_editor = get_editor(view);
    await act(async () =>
      q_editor.dispatch({ changes: { from: 0, to: q_editor.state.doc.length, insert: "新排队" } }),
    );
    await act(async () =>
      view.querySelector<HTMLButtonElement>(".agent-composer__inline-submit")!.click(),
    );
    expect(updateQueuedMessage).toHaveBeenCalledWith("q1", { text: "新排队" });

    // 3. 分叉确认取消不提交，失败保留弹窗
    const fork_btn = [
      ...view.querySelectorAll<HTMLButtonElement>(".agent-message-actions button"),
    ].find((b) => b.textContent === "agent_page.action.fork")!;
    await act(async () => fork_btn.click());
    await act(async () => portal_btn("cancel").click());
    expect(forkRound).not.toHaveBeenCalled();

    await act(async () => fork_btn.click());
    await act(async () => portal_btn("primary-action").click());
    expect(forkRound).toHaveBeenCalledWith("user-1");
    expect(document.body.querySelector('[data-slot="alert-dialog-content"]')).not.toBeNull();
  });

  it("查看子代理时保留草稿并显示其模型用量，切回主对话恢复待决策问题", async () => {
    const read_subagent = vi.fn<(id: string) => Promise<AgentSubagentSnapshot>>(async () => ({
      chatId: "chat-1",
      model: { id: "ag-1", thinkingLevel: "HIGH" },
      context: { tokens: 50_000, compactable: false },
      usage: { input: 40_000, output: 10_000, cacheRead: 20_000, cacheWrite: 0 },
      tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 91.25 },
      entries: [
        {
          kind: "user_message",
          id: "sub:42:prompt",
          delivery: "round",
          text: "子代理任务指令",
          createdAt: 1000,
          status: "running",
          endedAt: null,
          averageTokensPerSecond: null,
        },
      ],
    }));
    const chat_store = {
      read_subagent,
      subscribe_subagent_events: () => () => {},
    } as unknown as AgentChatStore;
    const pendingQuestion = {
      id: "q-1",
      question: {
        prompt: "请选择方案",
        options: [{ id: "opt-1", label: "继续" }] as [{ id: string; label: string }],
      },
    };
    const input = build_state().input;
    input.draft.write("主对话未发草稿");

    const state = build_state({
      input,
      doing: "主对话任务阶段",
      inputQueue: {
        paused: false,
        canSendNow: true,
        items: [{ id: "q1", text: "排队", status: "queued", createdAt: 1 }],
      },
    });
    const view = await render_page(state, true, { chat_store });
    await act(async () => get_btn(view, "agent_page.action.edit").click());
    const queue_editor = () => get_editor(view.querySelector<HTMLElement>(".agent-input-queue")!);
    await act(async () => queue_editor().dispatch({ changes: { from: 0, insert: "编辑中" } }));

    // 编辑队列时收到提问，两个未提交的输入都属于主会话。
    const question = { ...state, pendingQuestion };
    await render_page(question, true, { chat_store });
    const answer = () => view.querySelector<HTMLInputElement>(".agent-question-custom input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        answer(),
        "按章节处理",
      );
      answer().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render_page(question, true, { active_subagent_id: "42", chat_store });

    await vi.waitFor(() => {
      expect(view.textContent).toContain("子代理任务指令");
    });

    // 子会话复用底栏，主对话和草稿仍保持挂载。
    expect(view.querySelector(".agent-doing")).toBeNull();
    const bottom = view.querySelector<HTMLElement>(".agent-page__bottom-region")!;
    expect(bottom.dataset.question).toBe("false");
    const composer = view.querySelector<HTMLFormElement>(
      ".agent-page__composer-slot .agent-composer",
    )!;
    expect(composer.querySelector(".agent-composer__editor")?.hasAttribute("inert")).toBe(true);
    expect(composer.querySelector(".agent-composer__footer button:enabled")).toBeNull();
    expect(get_editor(composer).state.readOnly).toBe(true);
    expect(get_editor(composer).state.doc.toString()).toBe("主对话未发草稿");
    const model_trigger = composer.querySelector<HTMLButtonElement>(
      ".agent-composer__model-trigger",
    )!;
    expect(model_trigger.textContent).toContain("Antigravity Model");
    expect(model_trigger.textContent).toContain("25.0%");

    // 切回来仍要处理原问题。
    await render_page(question, true, { chat_store });
    expect(answer().value).toBe("按章节处理");
    expect(queue_editor().state.doc.toString()).toBe("编辑中排队");
    expect(view.textContent).not.toContain("子代理任务指令");
    expect(view.querySelector(".agent-doing")?.textContent).toContain("主对话任务阶段");
    expect(bottom.dataset.question).toBe("true");
    expect(get_editor(composer).state.doc.toString()).toBe("主对话未发草稿");
  });
});
