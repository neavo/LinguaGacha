import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { AGENT_INPUT_HISTORY_STORAGE_KEY } from "@frontend/app/session/agent/agent-input-history";
import type { AgentFileCandidate } from "@shared/agent-reference";
import { AgentInputDraft } from "@frontend/app/session/agent/agent-input-draft";
import { uploaded_file } from "../../../test/agent-upload-fixture";
import {
  act,
  createRef,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Shrink } from "lucide-react";
import { deleteCharBackward, isolateHistory, undo } from "@codemirror/commands";
import { EditorSelection, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { create_agent_skill_display_descriptions, type AgentChatSnapshot } from "@shared/agent";
import { AGENT_IMAGE_MAX_COUNT } from "@shared/agent-image";
import type { AgentInputState } from "@frontend/app/session/agent/agent-chat-context";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentMessageEditor, type AgentMessageEditorHandle } from "./agent-message-editor";
import { AgentFileContext } from "./agent-file-context";

type RenderEditorOptions = Partial<
  Pick<
    ComponentProps<typeof AgentMessageEditor>,
    | "read_only"
    | "presentation"
    | "role"
    | "on_cancel"
    | "skills"
    | "instructions"
    | "input_state"
    | "on_files"
    | "on_submit"
  >
> & { editor_ref?: RefObject<AgentMessageEditorHandle | null> };

type TestAgentInputState = AgentInputState & { accept_message: () => void };

const mention_files = vi.hoisted(() => ({
  files: [] as AgentFileCandidate[],
  status: "ready" as "loading" | "ready" | "error",
}));
const chat_mocks = vi.hoisted(() => ({
  api_get: vi.fn(),
  api_fetch: vi.fn(),
  open_event_stream: vi.fn(),
}));
const file_mocks = vi.hoisted(() => ({ toast: vi.fn(), path: vi.fn<(file: File) => string>() }));
const image_mocks = vi.hoisted(() => ({ upload: vi.fn() }));
const translate_fn = vi.hoisted(
  () => (key: string, params?: Record<string, string>) =>
    params ? `${key}:${Object.values(params).join(",")}` : key,
);

vi.mock("./use-agent-mention-files", () => ({ useAgentMentionFiles: () => mention_files }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_toast: file_mocks.toast,
  push_error_toast: file_mocks.toast,
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  ...chat_mocks,
  api_blob: async () => new Blob([], { type: "image/png" }),
  api_upload: image_mocks.upload,
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ locale: "zh-CN", t: translate_fn }),
}));

const skills = [
  {
    name: "glossary-audit",
    displayDescriptions: create_agent_skill_display_descriptions("审校术语"),
  },
  {
    name: "corpus-search",
    displayDescriptions: create_agent_skill_display_descriptions("检索语料"),
  },
];

const get_editor = (el: HTMLElement) =>
  EditorView.findFromDOM(el.querySelector<HTMLElement>(".cm-content")!)!;
const img_refs = (...ids: string[]) => ids.map((id) => `@image("uploads/${id}.png")`).join(" ");

function create_input_state(history: readonly string[] = []): TestAgentInputState {
  const draft = new AgentInputDraft(image_mocks.upload);
  const session: TestAgentInputState = {
    revision: 0,
    draft,
    read_history: () => history,
    replace_history: vi.fn(),
    accept_message: () => {
      draft.clear();
      session.revision += 1;
    },
  };
  return session;
}

function EditorFixture({
  options,
}: {
  options: RenderEditorOptions & { input_state: AgentInputState };
}) {
  return (
    <TooltipProvider>
      <AgentMessageEditor
        ref={options.editor_ref}
        presentation={options.presentation}
        role={options.role}
        read_only={options.read_only ?? false}
        skills={options.skills ?? skills}
        instructions={options.instructions}
        input_state={options.input_state}
        on_files={options.on_files}
        on_submit={options.on_submit ?? vi.fn()}
        on_cancel={options.on_cancel}
        render_actions={({ has_content, uploads_pending }, add_file, open_instructions) => {
          const can_submit = !options.read_only && has_content && !uploads_pending;
          return {
            can_submit,
            actions: (
              <>
                {add_file}
                {open_instructions}
              </>
            ),
            submit: (
              <button type="submit" className="agent-composer__submit" disabled={!can_submit}>
                发送
              </button>
            ),
          };
        }}
      />
    </TooltipProvider>
  );
}

async function set_doc(editor: EditorView, text: string, head = text.length): Promise<void> {
  await act(async () =>
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: text },
      selection: EditorSelection.cursor(head),
      annotations: isolateHistory.of("full"),
    }),
  );
}

async function press_key(
  content: HTMLElement,
  key: string,
  shiftKey = false,
  isComposing = false,
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key,
    code: key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "isComposing", { value: isComposing });
  await act(async () => {
    content.focus();
    content.dispatchEvent(event);
  });
  return event;
}

async function add_files(
  view: HTMLElement,
  files: File[],
  source: "editor-drop" | "paste" | "picker",
): Promise<void> {
  await act(async () => {
    if (source === "picker") {
      const input = view.querySelector<HTMLInputElement>(".agent-composer__file-input")!;
      Object.defineProperty(input, "files", { configurable: true, value: files });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const event = new Event(source === "paste" ? "paste" : "drop", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, source === "paste" ? "clipboardData" : "dataTransfer", {
      value: { types: ["Files"], files },
    });
    (source === "editor-drop"
      ? get_editor(view).contentDOM
      : view.querySelector("form")!
    ).dispatchEvent(event);
  });
}

describe("AgentMessageEditor", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let default_input: TestAgentInputState | null = null;

  beforeEach(() => {
    mention_files.files = [];
    mention_files.status = "ready";
    file_mocks.toast.mockClear();
    file_mocks.path.mockReset().mockReturnValue("");
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { getPathForFile: file_mocks.path } }),
    );
    image_mocks.upload.mockImplementation(async (_p: string, f: File) =>
      uploaded_file(`webp-${f.name}`),
    );
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    default_input = null;
    image_mocks.upload.mockClear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function render_content(children: ReactNode): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => root?.render(children));
    return container;
  }

  function render_editor(options: RenderEditorOptions = {}): Promise<HTMLDivElement> {
    default_input ??= create_input_state();
    return render_content(
      <EditorFixture options={{ ...options, input_state: options.input_state ?? default_input }} />,
    );
  }

  async function create_sending_editor() {
    window.localStorage.clear();
    window.localStorage.setItem(
      AGENT_INPUT_HISTORY_STORAGE_KEY,
      JSON.stringify(["最早消息", "更早消息", "历史消息"]),
    );
    const snapshot: AgentChatSnapshot = {
      chatId: "test-chat",
      revision: 0,
      state: "idle",
      model: null,
      pendingQuestion: null,
      entries: [],
      skills: [],
      inputQueue: { paused: false, canSendNow: false, items: [] },
      doing: null,
      context: { tokens: null, compactable: false },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      tokenSpeed: null,
      runOutput: {},
      subagents: [],
      completedRound: null,
    };
    chat_mocks.api_get.mockReset().mockResolvedValue(snapshot);
    chat_mocks.api_fetch.mockReset().mockResolvedValue({ revision: 0, status: "accepted" });
    chat_mocks.open_event_stream.mockReset().mockReturnValue({ addEventListener() {}, close() {} });
    const store = new AgentChatStore(window.localStorage, vi.fn());
    onTestFinished(() => store.disconnect());
    store.connect();
    await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));

    let sending: Promise<void> | undefined;
    function StoreProbe() {
      const input_state = useSyncExternalStore(store.subscribe_input, store.get_input);
      return (
        <EditorFixture
          options={{
            input_state,
            skills: [],
            on_submit: (msg) => {
              sending = store.actions.send(msg);
              void sending.catch(() => undefined);
            },
          }}
        />
      );
    }
    const view = await render_content(<StoreProbe />);
    return {
      store,
      editor: () => get_editor(view),
      sending: () => sending!,
      send: () =>
        act(async () => {
          view.querySelector<HTMLButtonElement>(".agent-composer__submit")!.click();
          await Promise.resolve();
        }),
      key: (k: string) => press_key(get_editor(view).contentDOM, k),
      remount: async () => {
        await act(async () => root?.render(null));
        await render_content(<StoreProbe />);
      },
    };
  }

  it("mention 菜单跨组排序、键鼠共享活动项、插入技能/文件引用与立即执行指令，禁用项不触发", async () => {
    const on_compact = vi.fn();
    const on_submit = vi.fn();
    mention_files.files = [
      { kind: "upload", path: "uploads/共同.txt", size: 10 },
      { kind: "workspace", path: "共同.txt", count: 1 },
    ];
    const compact_cmd = (disabled = false) => ({
      id: "compact_context" as const,
      icon: Shrink,
      title: "共同指令",
      description: "描述",
      disabled,
      execute: on_compact,
    });
    const view = await render_editor({
      skills: [{ ...skills[0]!, name: "共同技能" }],
      instructions: [compact_cmd(false)],
      on_submit,
    });
    const editor = get_editor(view);

    // 1. 默认与搜索按 skill -> instruction -> file 排序，键鼠共享活动项并插入引用
    await set_doc(editor, "@共同");
    const opts = [...view.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(opts.map((o) => o.dataset.kind)).toEqual([
      "skill",
      "instruction",
      "upload",
      "workspace",
    ]);
    await act(async () => opts[2]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })));
    expect(opts[2]!.getAttribute("aria-selected")).toBe("true");
    await press_key(editor.contentDOM, "Enter");
    expect(editor.state.doc.toString()).toBe('@upload_file("uploads/共同.txt") ');

    // 2. 选择可用指令移除筛选文本并执行；禁用指令不触发
    await set_doc(editor, "前 @compact 后", 10);
    await press_key(editor.contentDOM, "Enter");
    expect(editor.state.doc.toString()).toBe("前  后");
    expect(on_compact).toHaveBeenCalledOnce();

    await render_editor({ instructions: [compact_cmd(true)], on_submit });
    await set_doc(editor, "@compact");
    await press_key(editor.contentDOM, "Enter");
    expect(editor.state.doc.toString()).toBe("@compact");
    expect(on_compact).toHaveBeenCalledOnce();

    // 3. 零结果空态 Enter 直接发送；Shift+Enter 换行；IME 期间 Enter 不提交
    await set_doc(editor, "@missing");
    await press_key(editor.contentDOM, "Enter");
    expect(on_submit).toHaveBeenCalledWith({ text: "@missing" });

    await set_doc(editor, "正文");
    await press_key(editor.contentDOM, "Enter", true);
    expect(editor.state.doc.toString()).toBe("正文\n");
    on_submit.mockClear();
    await press_key(editor.contentDOM, "Enter", false, true);
    expect(on_submit).not.toHaveBeenCalled();
  });

  it("指令入口代写 @ 并在关闭/复点时撤回、手输 @ 保留；Escape 关闭后变更查询重开；原位编辑分级关闭", async () => {
    const on_cancel = vi.fn();
    mention_files.status = "loading";
    const view = await render_editor({
      instructions: [
        {
          id: "compact_context",
          icon: Shrink,
          title: "压缩",
          description: "",
          disabled: false,
          execute: vi.fn(),
        },
      ],
    });
    const editor = get_editor(view);
    const trigger = [...view.querySelectorAll("button")].find(
      (button) => button.textContent === "agent_page.action.common_instructions",
    )!;

    await set_doc(editor, "前文");
    await act(async () => trigger.click());
    expect(editor.state.doc.toString()).toBe("前文 @");
    expect(
      view.querySelector('button[data-kind="instruction"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    await act(async () => trigger.click());
    expect(editor.state.doc.toString()).toBe("前文");

    // 手动输入 @ 时点开关不删 @；Escape 关菜单后继续输入重开
    await set_doc(editor, "草稿 @g");
    await press_key(editor.contentDOM, "Escape");
    expect(view.querySelector('[role="listbox"]')).toBeNull();
    await act(async () =>
      editor.dispatch({ changes: { from: 5, insert: "l" }, selection: EditorSelection.cursor(6) }),
    );
    expect(view.querySelector('[role="listbox"]')).not.toBeNull();

    // 原位编辑：首次 Esc 关菜单，二次 Esc 取消编辑，read_only 时交还 Esc
    await render_editor({ presentation: "inline", on_cancel });
    await set_doc(editor, "@g");
    await press_key(editor.contentDOM, "Escape");
    expect(on_cancel).not.toHaveBeenCalled();
    await press_key(editor.contentDOM, "Escape");
    expect(on_cancel).toHaveBeenCalledOnce();
    await render_editor({ presentation: "inline", on_cancel, read_only: true });
    expect((await press_key(editor.contentDOM, "Escape")).defaultPrevented).toBe(false);
  });

  it("引用块整块删除且技能更新保撤销历史；批注与 append_draft 支持光标插入、原位编辑与撤销", async () => {
    const editor_ref = createRef<AgentMessageEditorHandle>();
    const input_state = create_input_state();
    const view = await render_editor({ editor_ref, input_state });
    const editor = get_editor(view);

    // 技能列表刷新保留 EditorView 和撤销栈；Backspace 整块删除 marker
    const marker = '@skill("glossary-audit")';
    await set_doc(editor, marker);
    await render_editor({ editor_ref, input_state, skills: [] });
    expect(get_editor(view)).toBe(editor);
    await act(async () => expect(deleteCharBackward(editor)).toBe(true));
    expect(editor.state.doc.toString()).toBe("");
    await act(async () => expect(undo(editor)).toBe(true));
    expect(editor.state.doc.toString()).toBe(marker);

    // 批注插入光标处，前方非历史变动后仍可原位保存与撤销
    await set_doc(editor, "前文后文", 2);
    await act(async () =>
      editor_ref.current?.add_response_annotation({ selectedText: "旧回复", comment: "原评论" }),
    );
    const token = view.querySelector<HTMLElement>(".agent-mention-token")!;
    await act(async () => {
      for (const type of ["mousedown", "mouseup", "click"]) {
        token.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX: 5 }),
        );
      }
    });
    const ta = document.querySelector<HTMLTextAreaElement>(".agent-annotation-editor__comment")!;
    await act(async () =>
      editor.dispatch({
        changes: { from: 0, insert: "补 " },
        annotations: Transaction.addToHistory.of(false),
      }),
    );
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        ta,
        "新评",
      );
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>(".agent-annotation-panel button")]
        .find((b) => b.getAttribute("aria-label") === "app.action.save")!
        .click(),
    );
    expect(editor.state.doc.toString()).toBe('补 前文 @annotation("旧回复", "新评") 后文');

    // append_draft 追加并设置选区且可撤销
    await set_doc(editor, "  原草稿  ");
    await act(async () =>
      expect(editor_ref.current?.append_draft("导入：[路径]", { from: 3, to: 7 })).toBe(true),
    );
    expect(
      editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to),
    ).toBe("[路径]");
    await act(async () => expect(undo(editor)).toBe(true));
    expect(editor.state.doc.toString()).toBe("  原草稿  ");
  });

  it("图片上传中禁用发送、右键删除可撤销、拖放粘贴混合分流告警、超上限转本机引用，只读/助手拦截拖放与上传失败回滚", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
    image_mocks.upload.mockReturnValueOnce(pending.promise);
    const input_state = create_input_state();
    const view = await render_editor({ input_state });
    const editor = get_editor(view);

    // 上传中禁发，完成后右键删除并撤销
    await add_files(view, [new File([], "a.png")], "picker");
    expect(view.querySelector<HTMLButtonElement>(".agent-composer__submit")!.disabled).toBe(true);
    await act(async () => pending.resolve(uploaded_file("a")));
    await act(async () =>
      view
        .querySelector<HTMLElement>(".agent-mention-token")!
        .dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        ),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!.click(),
    );
    expect(editor.state.doc.toString()).toBe("");
    await act(async () => expect(undo(editor)).toBe(true));
    expect(editor.state.doc.toString().trim()).toBe('@image("uploads/a.png")');

    // 混合正文拖放：无路径文件聚合告警、普通文件插 @file、图片上传可单独撤销
    await set_doc(editor, "前文替换后文");
    await act(async () => editor.dispatch({ selection: EditorSelection.range(2, 4) }));
    file_mocks.path.mockImplementation(({ name }) =>
      name.startsWith("virtual") ? "" : `E:/${name}`,
    );
    await add_files(
      view,
      [new File([], "virtual.zip"), new File(["x"], "notes.txt"), new File([], "pic.png")],
      "editor-drop",
    );
    expect(input_state.draft.read().text).toBe(
      '前文 @file("E:/notes.txt") @image("uploads/webp-pic.png.png") 后文',
    );
    expect(file_mocks.toast).toHaveBeenCalledWith("warning", "agent_page.error.invalid_file_path", {
      description: "virtual.zip",
    });

    // 超上限时本机图片转 @file，无路径截图继续占剩余额度
    const existing = img_refs(
      ...Array.from({ length: AGENT_IMAGE_MAX_COUNT - 1 }, (_, i) => `p${i}`),
    );
    await act(async () => input_state.draft.write(existing));
    file_mocks.path.mockImplementation(({ name }) =>
      name.startsWith("shot") ? "" : `E:/原稿/${name}`,
    );
    await add_files(
      view,
      [new File([], "new.png"), new File([], "shot1.png"), new File([], "shot2.png")],
      "paste",
    );
    expect(input_state.draft.read().text).toBe(
      existing + ' @file("E:/原稿/new.png") ' + img_refs("webp-shot1.png") + " ",
    );

    // 上传失败保留原正文；只读/助手拦截拖放和文件选择
    await act(async () => input_state.draft.write("保留正文"));
    image_mocks.upload.mockRejectedValueOnce(new Error("offline"));
    await add_files(view, [new File([], "fail.png")], "picker");
    expect(input_state.draft.read()).toEqual({ text: "保留正文", pending_uploads: 0 });

    image_mocks.upload.mockClear();
    await render_editor({ input_state, read_only: true });
    await add_files(view, [new File([], "locked.png")], "picker");
    await render_editor({ input_state, role: "assistant" });
    await add_files(view, [new File(["t"], "notes.txt")], "editor-drop");
    expect(image_mocks.upload).not.toHaveBeenCalled();
  });

  it("只读时选择和粘贴文件都不能触发页面的工程预览", async () => {
    const on_files = vi.fn();
    const view = await render_editor({ on_files, read_only: true });
    const project = new File([], "locked.lg");
    await add_files(view, [project], "picker");
    await add_files(view, [project], "paste");
    expect(on_files).not.toHaveBeenCalled();
  });

  it("引用悬停提示路径与图片缩略图并随文档修改关闭；只读仍可打开本机引用、有选区交还原生右键", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:editor-preview-1");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const revealPath = vi.fn(async () => undefined);
    vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock({ methods: { revealPath } }));

    const input_state = create_input_state();
    const view = await render_content(
      <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat-1", active: true }}>
        <EditorFixture options={{ input_state, read_only: true }} />
      </AgentFileContext>,
    );
    const editor = get_editor(view);
    await act(async () => input_state.draft.write('@image("uploads/cover.png") @file("E:/a.txt")'));
    const [img_token, file_token] = view.querySelectorAll<HTMLElement>(".agent-mention-token");

    vi.useFakeTimers();
    await act(async () => {
      img_token!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      await vi.runOnlyPendingTimersAsync();
    });
    expect(
      document.body.querySelector<HTMLImageElement>('[role="tooltip"] img')?.getAttribute("src"),
    ).toBe("blob:editor-preview-1");
    vi.useRealTimers();

    // 拖选不触发点击打开；原地点击打开本机引用；有选区右键交还原生菜单
    const mouse = (type: string, clientX: number, button = 0) =>
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button, detail: 1 });
    await act(async () => {
      file_token!.dispatchEvent(mouse("mousedown", 5));
      file_token!.dispatchEvent(mouse("mouseup", 35));
      file_token!.dispatchEvent(mouse("click", 35));
    });
    expect(revealPath).not.toHaveBeenCalled();
    chat_mocks.api_fetch.mockResolvedValueOnce({
      chatId: "chat-1",
      kind: "file",
      name: "a.txt",
      path: "a.txt",
      preview: null,
    });
    await act(async () => {
      file_token!.dispatchEvent(mouse("mousedown", 5));
      file_token!.dispatchEvent(mouse("mouseup", 5));
      file_token!.dispatchEvent(mouse("click", 5));
    });
    expect(revealPath).toHaveBeenCalledExactlyOnceWith("E:/a.txt");

    await act(async () => editor.dispatch({ selection: EditorSelection.range(0, 10) }));
    const selected_ctx = mouse("contextmenu", 5, 2);
    await act(async () => file_token!.dispatchEvent(selected_ctx));
    expect(selected_ctx.defaultPrevented).toBe(false);
  });

  it("纯文本历史仅从首行启动双向浏览，外部替换或手动编辑退出浏览，发送回执正确清空并保护等待期间新输入", async () => {
    // 1. 本地历史首行限制、双向恢复草稿与外部替换退出
    const local_input = create_input_state(["第一条", "第二条"]);
    const local_view = await render_editor({ input_state: local_input });
    const local_ed = get_editor(local_view);
    await set_doc(local_ed, "行1\n行2", 5);
    await press_key(local_ed.contentDOM, "ArrowUp");
    expect(local_ed.state.doc.toString()).toBe("行1\n行2"); // 非首行不触发

    await act(async () => local_ed.dispatch({ selection: EditorSelection.cursor(0) }));
    await press_key(local_ed.contentDOM, "ArrowUp");
    expect(local_ed.state.doc.toString()).toBe("第二条");
    await press_key(local_ed.contentDOM, "ArrowUp");
    expect(local_ed.state.doc.toString()).toBe("第一条");
    await press_key(local_ed.contentDOM, "ArrowDown");
    await press_key(local_ed.contentDOM, "ArrowDown");
    expect(local_ed.state.doc.toString()).toBe("行1\n行2");

    await press_key(local_ed.contentDOM, "ArrowUp");
    await act(async () => local_input.draft.write("外部替换"));
    await press_key(local_ed.contentDOM, "ArrowDown");
    expect(local_ed.state.doc.toString()).toBe("外部替换");

    // 2. 真实 Store 联调：历史召回重挂载保留、发送失败保留重试清空、迟到回执不冲掉等待期间的新输入
    const session = await create_sending_editor();
    await act(async () =>
      session.store.get_input().draft.write('原草稿 @upload_file("uploads/f.txt")'),
    );
    await session.key("ArrowUp");
    await session.remount();
    expect(session.editor().state.doc.toString()).toBe("历史消息");

    chat_mocks.api_fetch.mockRejectedValueOnce(new Error("offline"));
    await session.send();
    await act(async () => expect(session.sending()).rejects.toThrow("offline"));
    expect(session.editor().state.doc.toString()).toBe("历史消息");

    const late_receipt = Promise.withResolvers<unknown>();
    chat_mocks.api_fetch.mockReturnValueOnce(late_receipt.promise);
    await session.send();
    await vi.waitFor(() => expect(chat_mocks.api_fetch).toHaveBeenCalledTimes(2));
    await set_doc(session.editor(), "等待期间的新输入");
    await act(async () => {
      late_receipt.resolve({ revision: 0, status: "accepted" });
      await session.sending();
    });
    expect(session.editor().state.doc.toString()).toBe("等待期间的新输入");
  });
});
