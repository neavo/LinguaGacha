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
  type RefObject,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Shrink } from "lucide-react";

import { deleteCharBackward, undo } from "@codemirror/commands";
import { EditorSelection, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { AGENT_MESSAGE_IMAGE_LIMIT, type AgentChatSnapshot } from "@shared/agent";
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
    | "on_submit"
  >
> & { editor_ref?: RefObject<AgentMessageEditorHandle | null> };

type TestAgentInputState = AgentInputState & { accept_message: () => void };

const mention_files = vi.hoisted(() => ({
  files: [] as AgentFileCandidate[],
  status: "ready" as "loading" | "ready" | "error",
}));
vi.mock("./use-agent-mention-files", () => ({
  useAgentMentionFiles: () => mention_files,
}));
const chat_mocks = vi.hoisted(() => ({
  api_get: vi.fn(),
  api_fetch: vi.fn(),
  open_event_stream: vi.fn(),
}));
const file_mocks = vi.hoisted(() => ({ toast: vi.fn(), path: vi.fn<(file: File) => string>() }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_toast: file_mocks.toast,
  push_error_toast: file_mocks.toast,
}));
const image_mocks = vi.hoisted(() => ({ upload: vi.fn() }));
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
  useI18n: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, string>) =>
      params === undefined ? key : `${key}:${Object.values(params).join(",")}`,
  }),
}));

const skills = [
  {
    name: "glossary-audit",
    displayDescriptions: {
      "zh-CN": "审校术语",
      "en-US": "Review glossary",
      "de-DE": "Glossar prüfen",
      "ja-JP": "Glossar prüfen",
      "ko-KR": "Glossar prüfen",
      "pt-BR": "Revisar glossário",
      "vi-VN": "Rà soát thuật ngữ",
    },
  },
  {
    name: "corpus-search",
    displayDescriptions: {
      "zh-CN": "检索语料",
      "en-US": "Search corpus",
      "de-DE": "Korpus durchsuchen",
      "ja-JP": "Korpus durchsuchen",
      "ko-KR": "Korpus durchsuchen",
      "pt-BR": "Pesquisar corpus",
      "vi-VN": "Tra cứu kho ngữ liệu",
    },
  },
];

describe("AgentMessageEditor", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let default_input_state: TestAgentInputState | null = null;

  beforeEach(() => {
    mention_files.files = [];
    mention_files.status = "ready";
    file_mocks.toast.mockClear();
    file_mocks.path.mockReset().mockReturnValue("");
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { getPathForFile: file_mocks.path } }),
    );
    image_mocks.upload.mockImplementation(async (_path: string, file: File) =>
      uploaded_file(`webp-${file.name}`),
    );
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    default_input_state = null;
    image_mocks.upload.mockClear();
    vi.unstubAllGlobals();
  });

  it("鼠标高光按帧跟随主输入，离开或切换原位编辑后清除", async () => {
    const view = await render_editor();
    const form = view.querySelector("form")!;
    const footer = form.querySelector(".agent-composer__footer")!;
    const bounds = vi
      .spyOn(form, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(100, 200, 400, 150));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const position = () => form.style.getPropertyValue("--agent-composer-highlight-position");
    const move = (clientX: number, clientY: number) =>
      footer.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", clientX, clientY }),
      );

    move(150, 220);
    move(180, 230);
    vi.advanceTimersToNextFrame();
    expect(position()).toBe("80px 30px");
    expect(bounds).toHaveBeenCalledOnce();

    move(180, 190);
    vi.advanceTimersToNextFrame();
    expect(position()).toBe("");

    move(140, 230);
    form.dispatchEvent(new PointerEvent("pointerleave"));
    vi.advanceTimersToNextFrame();
    expect(position()).toBe("");

    move(180, 230);
    vi.advanceTimersToNextFrame();

    await render_editor({ presentation: "inline" });
    move(180, 230);
    vi.advanceTimersToNextFrame();
    expect(position()).toBe("");
  });

  it("技能列表变化保持引用块、编辑器和撤销历史", async () => {
    const view = await render_editor();
    const editor = get_editor(view);
    const text = '@skill("glossary-audit")';
    await set_document(editor, text, text.length);
    expect(view.querySelector(".agent-mention-token")).not.toBeNull();
    await render_editor({ skills: [] });
    expect(get_editor(view)).toBe(editor);
    expect(editor.state.doc.toString()).toBe(text);
    expect(view.querySelector(".agent-mention-token")).not.toBeNull();
    await render_editor({ skills });
    expect(view.querySelector(".agent-mention-token")).not.toBeNull();
    await act(async () => {
      undo(editor);
    });
    expect(editor.state.doc.toString()).toBe("");
  });

  it("选择技能插入 marker，选择压缩指令则移除筛选文本并立即执行", async () => {
    const on_submit = vi.fn();
    const on_compact = vi.fn();
    const view = await render_editor({
      on_submit,
      instructions: [
        {
          id: "compact_context",
          icon: Shrink,
          title: "压缩上下文",
          description: "",
          disabled: false,
          execute: on_compact,
        },
      ],
    });
    const editor = get_editor(view);
    const content = editor.contentDOM;

    await set_document(editor, "前 @glo", 6);
    await dispatch_key(content, "Enter");
    expect(editor.state.doc.toString()).toBe('前 @skill("glossary-audit") ');
    expect(view.querySelector(".agent-mention-token")?.textContent).toBe(
      '@skill("glossary-audit")',
    );

    await set_document(editor, "前 @compact 后", 10);
    await dispatch_key(content, "Enter");
    expect(editor.state.doc.toString()).toBe("前  后");
    expect(on_compact).toHaveBeenCalledOnce();
    expect(on_submit).not.toHaveBeenCalled();
  });

  it.each(["loading", "error"] as const)(
    "文件状态为 %s 时指令入口立即定位，关闭或选中恢复原文",
    async (status) => {
      mention_files.status = status;
      const options = {
        instructions: [
          {
            id: "compact_context",
            icon: Shrink,
            title: "压缩上下文",
            description: "",
            disabled: false,
            execute: vi.fn(),
          },
        ],
      };
      const view = await render_editor(options);
      const editor = get_editor(view);
      const open = view.querySelector<HTMLButtonElement>(".agent-composer__instructions-trigger")!;
      await set_document(editor, "前文", 2);

      await act(async () => open.click());
      expect(editor.state.doc.toString()).toBe("前文 @");
      expect(
        view.querySelector('button[data-kind="instruction"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(
        view.querySelector(
          '[aria-labelledby="agent-mention-files-label"] .agent-mention-menu__empty',
        )?.textContent,
      ).toBe(`agent_page.mention.files.${status}`);
      mention_files.status = "ready";
      mention_files.files = [{ kind: "workspace", path: "章节.txt", count: 1 }];
      await render_editor(options);
      expect(
        view.querySelector('button[data-kind="instruction"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      await dispatch_key(editor.contentDOM, "Escape");
      expect(editor.state.doc.toString()).toBe("前文");

      await act(async () => open.click());
      await dispatch_key(editor.contentDOM, "Enter");
      expect(editor.state.doc.toString()).toBe("前文");

      await act(async () => open.click());
      await act(async () =>
        editor.dispatch({
          changes: { from: 4, insert: "压" },
          selection: EditorSelection.cursor(5),
        }),
      );
      await dispatch_key(editor.contentDOM, "Escape");
      expect(editor.state.doc.toString()).toBe("前文 @压");
    },
  );

  it("再次点击指令入口收起菜单并撤回代写 @，手动输入的 @ 则保持原文", async () => {
    const view = await render_editor({ instructions: [] });
    const editor = get_editor(view);
    const trigger = view.querySelector<HTMLButtonElement>(".agent-composer__instructions-trigger")!;
    await set_document(editor, "前文", 2);

    await act(async () => trigger.click());
    expect(view.querySelector('[role="listbox"]')).not.toBeNull();
    const mouse_down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => {
      trigger.dispatchEvent(mouse_down);
      trigger.click();
    });
    expect(mouse_down.defaultPrevented).toBe(true);
    expect(view.querySelector('[role="listbox"]')).toBeNull();
    expect(editor.state.doc.toString()).toBe("前文");

    await set_document(editor, "草稿 @", 4);
    expect(view.querySelector('[role="listbox"]')).not.toBeNull();
    await act(async () => trigger.click());
    expect(view.querySelector('[role="listbox"]')).toBeNull();
    expect(editor.state.doc.toString()).toBe("草稿 @");
  });

  it.each(["", "共同"])(
    "默认与搜索菜单按技能、指令、文件顺序展示并支持跨组选择：%j",
    async (query) => {
      mention_files.files = [
        { kind: "upload", path: "uploads/共同.txt", size: 10 },
        { kind: "workspace", path: "共同.txt", count: 1 },
      ];
      const view = await render_editor({
        skills: [{ ...skills[0]!, name: "共同技能" }],
        instructions: [
          {
            id: "command",
            icon: Shrink,
            title: "共同指令",
            description: "",
            disabled: false,
            execute: vi.fn(),
          },
        ],
      });
      const editor = get_editor(view);
      const text = `@${query}`;
      await set_document(editor, text, text.length);
      const options = [...view.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      expect(options.map((option) => option.dataset.kind)).toEqual(
        query === ""
          ? ["skill", "instruction", "workspace"]
          : ["skill", "instruction", "upload", "workspace"],
      );
      await dispatch_key(editor.contentDOM, "ArrowDown");
      expect(options[1]!.getAttribute("aria-selected")).toBe("true");
      await dispatch_key(editor.contentDOM, "ArrowDown");
      const selected = view.querySelector<HTMLButtonElement>(
        '[role="option"][aria-selected="true"]',
      )!;
      expect(selected.dataset.kind).toBe(query === "" ? "workspace" : "upload");
      expect(editor.contentDOM.getAttribute("aria-activedescendant")).toBe(selected.id);
      await dispatch_key(editor.contentDOM, "Enter");
      expect(editor.state.doc.toString()).toBe(
        query === "" ? '@workspace_file("共同.txt") ' : '@upload_file("uploads/共同.txt") ',
      );
    },
  );

  it("打开中的 mention 菜单随技能集合更新并保留草稿", async () => {
    const view = await render_editor();
    const editor = get_editor(view);
    await set_document(editor, "草稿 @", 4);
    expect(
      view.querySelectorAll('[aria-labelledby="agent-mention-skills-label"] [role="option"]'),
    ).toHaveLength(2);
    await render_editor({ skills: skills.slice(1) });
    const options = view.querySelectorAll(
      '[aria-labelledby="agent-mention-skills-label"] [role="option"]',
    );
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("corpus-search");
    expect(editor.state.doc.toString()).toBe("草稿 @");
  });

  it("禁用的压缩指令保持筛选文本且不可触发", async () => {
    const on_compact = vi.fn();
    const view = await render_editor({
      instructions: [
        {
          id: "compact_context",
          icon: Shrink,
          title: "压缩上下文",
          description: "暂无可压缩的历史消息",
          disabled: true,
          execute: on_compact,
        },
      ],
    });
    const editor = get_editor(view);
    await set_document(editor, "@compact", 8);
    const option = (await wait_for_element(view, '[role="option"]')) as HTMLButtonElement;

    expect(option.disabled).toBe(true);
    await dispatch_key(editor.contentDOM, "Enter");
    expect(editor.state.doc.toString()).toBe("@compact");
    expect(on_compact).not.toHaveBeenCalled();
  });

  it("方向键导航到深层技能候选时把活动项滚入菜单可视区域", async () => {
    const scroll_into_view = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => undefined);
    try {
      const view = await render_editor({
        skills: Array.from({ length: 24 }, (_, index) => ({
          name: `skill-${index.toString()}`,
          displayDescriptions: {
            "zh-CN": `角色能力 ${index.toString()}`,
            "en-US": "",
            "de-DE": "",
            "ja-JP": "",
            "ko-KR": "",
            "pt-BR": "",
            "vi-VN": "",
          },
        })),
      });
      const editor = get_editor(view);

      await set_document(editor, "@角色", 3);
      scroll_into_view.mockClear();
      for (let index = 0; index < 10; index += 1) {
        await dispatch_key(editor.contentDOM, "ArrowDown");
      }

      expect(scroll_into_view.mock.contexts.at(-1)).toBe(
        view.querySelector("#agent-mention-option-10"),
      );
      expect(scroll_into_view).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
    } finally {
      scroll_into_view.mockRestore();
    }
  });

  it("技能 marker 在输入框中整块显示和删除，底层仍保留原始文本", async () => {
    const view = await render_editor();
    const editor = get_editor(view);
    const marker = '@skill("glossary-audit")';
    await set_document(editor, marker, marker.length);

    expect(view.querySelector(".agent-mention-token")?.textContent).toBe(marker);
    expect(editor.state.doc.toString()).toBe(marker);
    await act(async () => expect(deleteCharBackward(editor)).toBe(true));
    expect(editor.state.doc.toString()).toBe("");
  });

  it("零结果保持菜单空态，方向键不访问非法索引，Enter 仍发送正文", async () => {
    const on_submit = vi.fn();
    const view = await render_editor({ on_submit });
    const editor = get_editor(view);
    await set_document(editor, "@missing", 8);
    const menu = await wait_for_element(view, '[role="listbox"]');
    expect(menu.querySelector('[role="option"]')).toBeNull();
    expect(editor.contentDOM.hasAttribute("aria-activedescendant")).toBe(false);
    await dispatch_key(editor.contentDOM, "ArrowDown");
    expect(editor.state.doc.toString()).toBe("@missing");
    await dispatch_key(editor.contentDOM, "Enter");
    expect(on_submit).toHaveBeenCalledWith({ text: "@missing" });
  });

  it("Escape 关闭当前菜单，查询变化后重新打开", async () => {
    const view = await render_editor();
    const editor = get_editor(view);
    await set_document(editor, "@g", 2);
    await wait_for_element(view, '[role="listbox"]');
    await dispatch_key(editor.contentDOM, "Escape");
    expect(view.querySelector('[role="listbox"]')).toBeNull();
    expect(editor.state.doc.toString()).toBe("@g");
    await act(async () =>
      editor.dispatch({
        changes: { from: 2, insert: "l" },
        selection: EditorSelection.cursor(3),
      }),
    );
    expect(await wait_for_element(view, '[role="listbox"]')).not.toBeNull();
  });

  it("Shift+Enter 换行，IME composing 期间 Enter 不选择也不发送", async () => {
    const on_submit = vi.fn();
    const view = await render_editor({ on_submit });
    const editor = get_editor(view);
    await set_document(editor, "正文", 2);
    await dispatch_key(editor.contentDOM, "Enter", true);
    expect(editor.state.doc.toString()).toBe("正文\n");

    await set_document(editor, "@glo", 4);
    await dispatch_key(editor.contentDOM, "Enter", false, true);
    expect(editor.state.doc.toString()).toBe("@glo");
    expect(on_submit).not.toHaveBeenCalled();
  });

  it("用纯文本历史双向浏览并恢复当前草稿", async () => {
    const input_state = create_input_state(["第一条", '检查 @skill("glossary-audit") 完成']);
    const view = await render_editor({ input_state });
    const editor = get_editor(view);
    await set_document(editor, "当前草稿", 4);
    await dispatch_key(editor.contentDOM, "ArrowUp");
    expect(editor.state.doc.toString()).toBe('检查 @skill("glossary-audit") 完成');
    expect(input_state.draft.read().text).toBe(editor.state.doc.toString());
    await dispatch_key(editor.contentDOM, "ArrowUp");
    expect(editor.state.doc.toString()).toBe("第一条");
    await dispatch_key(editor.contentDOM, "ArrowDown");
    await dispatch_key(editor.contentDOM, "ArrowDown");
    expect(editor.state.doc.toString()).toBe("当前草稿");
    expect(input_state.draft.read().text).toBe("当前草稿");
  });

  it("外部草稿替换退出旧浏览，后续恢复采用新正文", async () => {
    const input_state = create_input_state(["历史正文"]);
    const view = await render_editor({ input_state });
    const editor = get_editor(view);
    await set_document(editor, "原草稿", 3);
    await dispatch_key(editor.contentDOM, "ArrowUp");
    await act(async () => input_state.draft.write("替换正文"));
    await dispatch_key(editor.contentDOM, "ArrowDown");
    expect(editor.state.doc.toString()).toBe("替换正文");
    await dispatch_key(editor.contentDOM, "ArrowUp");
    await dispatch_key(editor.contentDOM, "ArrowDown");
    expect(editor.state.doc.toString()).toBe("替换正文");
  });

  it("历史导航只从视觉首行启动，并在用户编辑后退出", async () => {
    const input_state = create_input_state(["历史消息"]);
    const view = await render_editor({ input_state });
    const editor = get_editor(view);
    const draft = "第一行\n第二行";
    await set_document(editor, draft, draft.length);

    await dispatch_key(editor.contentDOM, "ArrowUp");
    expect(editor.state.doc.toString()).toBe(draft);
    await act(async () => {
      editor.dispatch({ selection: EditorSelection.cursor(0) });
    });
    await dispatch_key(editor.contentDOM, "ArrowUp");
    expect(editor.state.doc.toString()).toBe("历史消息");

    await act(async () =>
      editor.dispatch({
        changes: { from: editor.state.doc.length, insert: "！" },
        selection: EditorSelection.cursor(editor.state.doc.length + 1),
      }),
    );
    await dispatch_key(editor.contentDOM, "ArrowDown");
    expect(editor.state.doc.toString()).toBe("历史消息！");
  });

  it("跨重渲染保留完整草稿，并在受理后同步清空编辑器", async () => {
    const input_state = create_input_state();
    const editor_ref = createRef<AgentMessageEditorHandle>();
    const on_submit = vi.fn();
    const view = await render_editor({ editor_ref, input_state, on_submit });
    await act(async () => editor_ref.current?.append_draft('  检查 @skill("glossary-audit")  '));
    await click_send(view);
    expect(on_submit).toHaveBeenCalledWith({
      text: '检查 @skill("glossary-audit")',
    });
    input_state.accept_message();
    await render_editor({ editor_ref, input_state, on_submit });
    expect(get_editor(view).state.doc.toString()).toBe("");
  });

  it.each([
    {
      draft: '\n  原草稿 @annotation("引用正文")  \n\n',
      prefix: '原草稿 @annotation("引用正文")' + "\n",
      selection: { from: 3, to: 7 },
    },
    { draft: " \n\n ", prefix: "", selection: undefined },
  ])("预置指令追加到修剪后的草稿 $draft，可一次撤销", async ({ draft, prefix, selection }) => {
    const input_state = create_input_state();
    const editor_ref = createRef<AgentMessageEditorHandle>();
    const view = await render_editor({ input_state, editor_ref });
    const editor = get_editor(view);
    const text = "导入：[路径]";
    await set_document(editor, draft, draft.length);
    await act(async () => {
      expect(editor_ref.current?.append_draft(text, selection)).toBe(true);
    });
    expect(input_state.draft.read()).toEqual({ text: prefix + text, pending_uploads: 0 });
    expect(editor.hasFocus).toBe(true);
    if (selection) {
      expect(
        editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to),
      ).toBe("[路径]");
    } else {
      expect(editor.state.selection.main.head).toBe(text.length);
    }
    await act(async () => {
      expect(undo(editor)).toBe(true);
    });
    expect(input_state.draft.read()).toEqual({ text: draft, pending_uploads: 0 });
  });

  it("图片上传完成前禁用发送，右键删除引用可一次撤销", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
    image_mocks.upload.mockReturnValueOnce(pending.promise);
    const on_submit = vi.fn();
    const view = await render_editor({ on_submit });
    await add_files(view, [new File([], "a.png")], "picker");
    expect(view.querySelector<HTMLButtonElement>(".agent-composer__submit")!.disabled).toBe(true);
    await act(async () => pending.resolve(uploaded_file("a")));
    const marker = '@image("uploads/a.png")';
    await click_send(view);
    expect(on_submit).toHaveBeenCalledExactlyOnceWith({ text: marker });

    const editor = get_editor(view);
    const token = view.querySelector<HTMLElement>(".agent-mention-token")!;
    await act(async () =>
      token.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
        }),
      ),
    );
    expect(document.querySelector('[role="separator"]')).not.toBeNull();
    const remove = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!;
    expect(remove.textContent).toBe("app.action.delete");
    await act(async () => remove.click());
    expect(editor.state.doc.toString()).toBe("");
    await act(async () => expect(undo(editor)).toBe(true));
    expect(editor.state.doc.toString().trim()).toBe(marker);
  });

  it("拖入与粘贴图片均按顺序追加到草稿", async () => {
    const input_state = create_input_state();
    const view = await render_editor({ input_state });
    const form = view.querySelector<HTMLFormElement>(".agent-composer");
    if (form === null) throw new Error("缺少 Composer 表单");
    const dropped = new File([], "drop.gif", { type: "image/gif" });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      value: { types: ["Files"], files: [dropped], dropEffect: "none" },
    });
    await act(async () => {
      form.dispatchEvent(drop);
      await Promise.resolve();
    });

    const pasted = new File([], "paste.png", { type: "image/png" });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [pasted] } });
    await act(async () => {
      form.dispatchEvent(paste);
      await Promise.resolve();
    });

    expect(input_state.draft.read()).toEqual({
      text: image_references("webp-drop.gif", "webp-paste.png") + " ",
      pending_uploads: 0,
    });
    expect(view.querySelectorAll(".agent-mention-token")).toHaveLength(2);
  });

  it("正文文件拖放读取最新权限，助手编辑也不读取文件文本", async () => {
    const input_state = create_input_state();
    const view = await render_editor({ input_state });
    const read_text = vi
      .spyOn(FileReader.prototype, "readAsText")
      .mockImplementation(() => undefined);
    try {
      for (const options of [{ read_only: true }, { role: "assistant" as const }]) {
        await render_editor({ input_state, ...options });
        const drop = new DragEvent("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(drop, "dataTransfer", {
          value: { types: ["Files"], files: [new File(["text"], "notes.txt")] },
        });
        await act(async () => get_editor(view).contentDOM.dispatchEvent(drop));
        expect(drop.defaultPrevented).toBe(true);
      }
      expect(read_text).not.toHaveBeenCalled();
      expect(image_mocks.upload).not.toHaveBeenCalled();
      expect(input_state.draft.read().pending_uploads).toBe(0);
    } finally {
      read_text.mockRestore();
    }
  });

  it("批注插入在光标处，前方正文变化后仍原位保存并可撤销", async () => {
    const editor_ref = createRef<AgentMessageEditorHandle>();
    const view = await render_editor({ editor_ref });
    const editor = get_editor(view);
    await set_document(editor, "前文后文", 2);
    await act(async () =>
      editor_ref.current?.add_response_annotation({
        selectedText: "旧回复",
        comment: "原评论",
      }),
    );
    const original = '前文 @annotation("旧回复", "原评论") 后文';
    expect(editor.state.doc.toString()).toBe(original);
    const token = view.querySelector<HTMLElement>(".agent-mention-token")!;
    await act(async () => {
      for (const type of ["mousedown", "mouseup", "click"]) {
        token.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX: 5 }),
        );
      }
    });
    const comment = document.querySelector<HTMLTextAreaElement>(
      ".agent-annotation-editor__comment",
    )!;
    expect(comment.value).toBe("原评论");
    await act(async () =>
      editor.dispatch({
        changes: { from: 0, insert: "补充 " },
        annotations: Transaction.addToHistory.of(false),
      }),
    );
    await act(async () => set_textarea_value(comment, "新评论\n补充"));
    const save = [
      ...document.querySelectorAll<HTMLButtonElement>(".agent-annotation-panel button"),
    ].find((button) => button.getAttribute("aria-label") === "app.action.save")!;
    await act(async () => save.click());
    expect(editor.state.doc.toString()).toBe(
      '补充 前文 @annotation("旧回复", "新评论\\n补充") 后文',
    );
    await act(async () => expect(undo(editor)).toBe(true));
    expect(editor.state.doc.toString()).toBe("补充 " + original);
  });

  it.each(["paste", "picker"] as const)("%s 只上传图片，其余路径在选区插入引用", async (source) => {
    const input_state = create_input_state();
    const view = await render_editor({ input_state });
    const editor = get_editor(view);
    await set_document(editor, "前文替换后文", 2);
    await act(async () => editor.dispatch({ selection: EditorSelection.range(2, 4) }));
    const files = [
      new File([], "photo.PNG"),
      new File([], "notes.JSON", { type: "application/octet-stream" }),
      new File([], "archive file"),
    ];
    file_mocks.path.mockImplementation((file) => `E:\\资料\\${file.name}`);
    await add_files(view, files, source);
    expect(input_state.draft.read()).toEqual({
      text: '前文 @file("E:\\\\资料\\\\notes.JSON") @file("E:\\\\资料\\\\archive file") @image("uploads/webp-photo.PNG.png") 后文',
      pending_uploads: 0,
    });
  });

  it("正文拖放保留已有引用、合并路径告警，图片插入可单独撤销", async () => {
    const input_state = create_input_state();
    input_state.draft.write("前文替换后文 " + image_references("existing"));
    const view = await render_editor({ input_state, presentation: "inline" });
    const editor = get_editor(view);
    await act(async () => editor.dispatch({ selection: EditorSelection.range(2, 4) }));
    file_mocks.path.mockImplementation(({ name }) =>
      name.startsWith("virtual") ? "" : `E:/${name}`,
    );
    await add_files(
      view,
      [
        new File([], "virtual.zip"),
        new File([], "virtual.docx"),
        new File(["原稿内容"], "notes.txt", { type: "text/plain" }),
        new File([], "image.png"),
      ],
      "editor-drop",
    );
    expect(input_state.draft.read()).toEqual({
      text:
        '前文 @file("E:/notes.txt") @image("uploads/webp-image.png.png") 后文 ' +
        image_references("existing"),
      pending_uploads: 0,
    });
    expect(file_mocks.toast).toHaveBeenCalledExactlyOnceWith(
      "warning",
      "agent_page.error.invalid_file_path",
      { description: "virtual.zip\nvirtual.docx" },
    );
    await act(async () => undo(editor));
    expect(input_state.draft.read()).toEqual({
      text: '前文 @file("E:/notes.txt") 后文 ' + image_references("existing"),
      pending_uploads: 0,
    });
  });

  it("超出草稿图片上限时整批本机图片转为引用，保留无路径图片", async () => {
    const existing = image_references(
      ...Array.from(
        { length: AGENT_MESSAGE_IMAGE_LIMIT - 1 },
        (_, index) => `page-${index.toString()}.png`,
      ),
    );
    const input_state = create_input_state();
    input_state.draft.write(existing);
    const view = await render_editor({ input_state });
    file_mocks.path.mockImplementation(({ name }) =>
      name.startsWith("screenshot") ? "" : `E:/原稿/${name}`,
    );
    await add_files(
      view,
      [
        new File([], "new-page.png"),
        new File([], "screenshot.png"),
        new File([], "screenshot-2.png"),
      ],
      "paste",
    );
    expect(file_mocks.toast).toHaveBeenCalledWith(
      "warning",
      "agent_page.upload.image_limit:" + AGENT_MESSAGE_IMAGE_LIMIT.toString(),
    );
    expect(input_state.draft.read()).toEqual({
      text:
        existing +
        ' @file("E:/原稿/new-page.png") ' +
        image_references("webp-screenshot.png") +
        " ",
      pending_uploads: 0,
    });
  });

  it("相邻文件块提示各自的完整路径，改写路径关闭旧提示", async () => {
    const view = await render_editor();
    const editor = get_editor(view);
    const before = '@file("E:/原稿/b.txt")@workspace_file("';
    await set_document(editor, `${before}章节/a.txt")`, 0);
    const token = view.querySelectorAll(".agent-mention-token")[1]!;
    expect(token.textContent).toBe('@workspace_file("a.txt")');
    const tooltip = () => document.body.querySelector('[role="tooltip"]');
    vi.useFakeTimers();
    try {
      await act(async () => {
        token.querySelector("span")!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        await vi.runOnlyPendingTimersAsync();
      });
      expect(tooltip()?.textContent).toBe("章节/a.txt");
      await act(async () =>
        editor.dispatch({
          changes: { from: before.length, to: before.length + 2, insert: "新章" },
        }),
      );
      expect(tooltip()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("编辑器内悬停图片引用显示缩略图并在文档变化时关闭，候选菜单图片项同样显示缩略图", async () => {
    let url_seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:editor-preview-${++url_seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    mention_files.files = [{ kind: "image", path: "uploads/cover.png", size: 2048 }];

    const input_state = create_input_state();
    const view = await render_content(
      <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat-editor", active: true }}>
        <EditorFixture options={{ input_state }} />
      </AgentFileContext>,
    );
    const editor = get_editor(view);
    await set_document(editor, '@image("uploads/cover.png")', 0);
    const token = view.querySelector<HTMLElement>(".agent-mention-token")!;

    vi.useFakeTimers();
    try {
      await act(async () => {
        token.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        await vi.runOnlyPendingTimersAsync();
      });
      const image = document.body.querySelector<HTMLImageElement>('[role="tooltip"] img');
      expect(image?.getAttribute("src")).toBe("blob:editor-preview-1");
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain(
        "uploads/cover.png",
      );

      await act(async () => {
        editor.dispatch({ changes: { from: 0, to: 0, insert: "前缀 " } });
      });
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      // 候选菜单中的图片项悬停同样展示缩略图与路径摘要。
      await set_document(editor, "@cover", 6);
      const row = view.querySelector<HTMLButtonElement>('button[data-kind="image"]')!;
      const trigger = row.closest<HTMLElement>("[data-tooltip-trigger]")!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        trigger.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
        );
        await vi.runOnlyPendingTimersAsync();
      });
      const candidate_img = document.body.querySelector<HTMLImageElement>('[role="tooltip"] img');
      expect(candidate_img?.getAttribute("src")).toBe("blob:editor-preview-2");
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain(
        "uploads/cover.png",
      );
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("只读时仍可打开本机引用，有选区时交还原生右键菜单", async () => {
    const revealPath = vi.fn(async () => undefined);
    vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock({ methods: { revealPath } }));
    const marker = '@file("E:/原稿/a.txt")';
    const input_state = create_input_state();
    input_state.draft.write(marker);
    const view = await render_editor({ input_state, read_only: true });
    const editor = get_editor(view);
    const token = editor.contentDOM.querySelector<HTMLElement>(".agent-mention-token")!;
    const mouse = (type: string, clientX: number, button = 0) =>
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        button,
        detail: 1,
      });
    await act(async () => {
      token.dispatchEvent(mouse("mousedown", 5));
      token.dispatchEvent(mouse("mouseup", 35));
      token.dispatchEvent(mouse("click", 35));
    });
    expect(revealPath).not.toHaveBeenCalled();
    await act(async () => {
      token.dispatchEvent(mouse("mousedown", 5));
      token.dispatchEvent(mouse("mouseup", 5));
      token.dispatchEvent(mouse("click", 5));
    });
    expect(revealPath).toHaveBeenCalledExactlyOnceWith("E:/原稿/a.txt");
    await act(async () => editor.dispatch({ selection: EditorSelection.range(0, marker.length) }));
    const selected = mouse("contextmenu", 5, 2);
    await act(async () => token.dispatchEvent(selected));
    expect(selected.defaultPrevented).toBe(false);

    await act(async () => editor.dispatch({ selection: EditorSelection.cursor(marker.length) }));
    const unselected = mouse("contextmenu", 5, 2);
    await act(async () => token.dispatchEvent(unselected));
    expect(unselected.defaultPrevented).toBe(true);
    const reveal = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "app.workspace.reveal_path",
    );
    await act(async () => reveal!.click());
    expect(revealPath).toHaveBeenCalledTimes(2);
  });

  it("文件选择返回时遵循当前编辑锁", async () => {
    const input_state = create_input_state();
    const view = await render_editor({ input_state });
    await render_editor({ input_state, read_only: true });
    const input = view.querySelector<HTMLInputElement>(".agent-composer__file-input")!;
    Object.defineProperty(input, "files", {
      value: [new File([], "locked.png", { type: "image/png" })],
    });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(input_state.draft.read().pending_uploads).toBe(0);
    expect(image_mocks.upload).not.toHaveBeenCalled();
  });

  it("上传失败只提示错误，保留正文并结束等待", async () => {
    const error = new Error("offline");
    image_mocks.upload.mockRejectedValueOnce(error);
    const input_state = create_input_state();
    input_state.draft.write("原正文");
    const view = await render_editor({ input_state });
    await add_files(view, [new File([], "notes.png")], "picker");
    expect(file_mocks.toast).toHaveBeenCalledExactlyOnceWith("agent_page.upload.failed", error);
    expect(input_state.draft.read()).toEqual({ text: "原正文", pending_uploads: 0 });
  });

  it("编辑锁阻止打开文件选择器", async () => {
    const view = await render_editor();
    const button = view.querySelector<HTMLButtonElement>(".agent-composer__file-trigger")!;
    const input = view.querySelector<HTMLInputElement>(".agent-composer__file-input")!;
    const open_picker = vi.spyOn(input, "click").mockImplementation(() => undefined);
    try {
      await act(async () => button.click());
      expect(open_picker).toHaveBeenCalledOnce();

      await render_editor({ read_only: true });
      expect(button.disabled).toBe(true);
      await act(async () => button.click());
      expect(open_picker).toHaveBeenCalledOnce();
    } finally {
      open_picker.mockRestore();
    }
  });

  it("原位编辑先关闭候选，再取消；保存期间交还 Escape", async () => {
    const on_cancel = vi.fn();
    const view = await render_editor({ presentation: "inline", on_cancel });
    const editor = get_editor(view);
    await set_document(editor, "@g", 2);
    await wait_for_element(view, '[role="listbox"]');
    await dispatch_key(editor.contentDOM, "Escape");
    expect(on_cancel).not.toHaveBeenCalled();
    await dispatch_key(editor.contentDOM, "Escape");
    expect(on_cancel).toHaveBeenCalledOnce();
    await render_editor({ presentation: "inline", on_cancel, read_only: true });
    expect((await dispatch_key(editor.contentDOM, "Escape")).defaultPrevented).toBe(false);
    expect(on_cancel).toHaveBeenCalledOnce();
  });

  it("文件候选展示完整路径，并只把引用写入正文", async () => {
    mention_files.files = [
      { kind: "workspace", path: "资料/角色设定.xlsx", count: 320 },
      { kind: "upload", path: "uploads/角色设定.xlsx", size: 128 },
    ];
    const input = create_input_state();
    const view = await render_editor({ input_state: input });
    const editor = get_editor(view);
    await set_document(editor, "@角色", 3);
    await wait_for_element(view, 'button[data-kind="workspace"], button[data-kind="upload"]');
    const options = [
      ...view.querySelectorAll<HTMLButtonElement>(
        'button[data-kind="workspace"], button[data-kind="upload"]',
      ),
    ];
    expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual([
      "资料/角色设定.xlsx",
      "uploads/角色设定.xlsx",
    ]);
    await act(async () => options[0]!.click());
    expect(editor.state.doc.toString()).toBe('@workspace_file("资料/角色设定.xlsx") ');
    expect(input.draft.read().pending_uploads).toBe(0);
  });

  it("鼠标与键盘共用活动项，回车选择当前行且鼠标移动不滚动菜单", async () => {
    const view = await render_editor();
    const editor = get_editor(view);
    await set_document(editor, "@", 1);
    await act(async () => editor.focus());
    const options = [...view.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    const scroll_into_view = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

    await act(async () => {
      options[1]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    expect(view.querySelectorAll('[role="option"][aria-selected="true"]')).toHaveLength(1);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    expect(editor.contentDOM.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
    expect(editor.hasFocus).toBe(true);
    expect(scroll_into_view).not.toHaveBeenCalled();

    await dispatch_key(editor.contentDOM, "ArrowUp");
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");
    // 键盘切换后，在同一行内继续移动鼠标也应重新接管活动项。
    await act(async () => {
      options[1]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    await dispatch_key(editor.contentDOM, "Enter");
    expect(editor.state.doc.toString()).toBe('@skill("corpus-search") ');
  });

  it.each([false, true])("候选整行显示标题与描述，禁用状态为 %j", async (disabled) => {
    const on_compact = vi.fn();
    const view = await render_editor({
      instructions: [
        {
          id: "compact_context",
          icon: Shrink,
          title: "压缩上下文",
          description: "暂无可压缩的历史消息",
          disabled,
          execute: on_compact,
        },
      ],
    });
    const editor = get_editor(view);
    await set_document(editor, "@", 1);
    const row = view.querySelector<HTMLButtonElement>('button[data-kind="instruction"]')!;
    const trigger = row.closest<HTMLElement>("[data-tooltip-trigger]")!;
    vi.useFakeTimers();
    try {
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        trigger.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
        );
        vi.runOnlyPendingTimers();
      });
      const tooltip = document.body.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toContain("压缩上下文");
      expect(tooltip?.textContent).toContain("暂无可压缩的历史消息");
      expect(row.getAttribute("aria-selected")).toBe(disabled ? "false" : "true");
      expect(on_compact).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("历史消息受理后清空正文且不携带原草稿的引用", async () => {
    const view = await create_sending_editor();
    await act(async () =>
      view.store.get_input().draft.write('原草稿 @upload_file("uploads/file.txt")'),
    );
    await view.key("ArrowUp");
    await view.send();
    await act(async () => {
      await view.sending();
    });
    expect(chat_mocks.api_fetch).toHaveBeenCalledWith(
      "/api/agent/message",
      expect.objectContaining({
        text: "历史消息",
      }),
    );
    expect(view.editor().state.doc.toString()).toBe("");
    expect(view.store.get_input().draft.read()).toEqual({ text: "", pending_uploads: 0 });
    await view.key("ArrowDown");
    expect(view.editor().state.doc.toString()).toBe("");
  });

  it("历史消息发送失败保留完整输入，重试受理后清空", async () => {
    const view = await create_sending_editor();
    await view.key("ArrowUp");
    chat_mocks.api_fetch.mockRejectedValueOnce(new Error("offline"));
    await view.send();
    await act(async () => {
      await expect(view.sending()).rejects.toThrow("offline");
    });
    expect(view.editor().state.doc.toString()).toBe("历史消息");
    expect(view.store.get_input().draft.read().text).toBe("历史消息");
    chat_mocks.api_fetch.mockImplementation(async (path) => ({
      revision: 0,
      status: path === "/api/agent/input-status" ? "cancelled" : "accepted",
    }));
    await view.send();
    await act(async () => {
      await view.sending();
    });
    expect(view.editor().state.doc.toString()).toBe("");
  });

  it.each(["edit", "history"] as const)("迟到回执保留等待期间的 %s 输入", async (change) => {
    const view = await create_sending_editor();
    const receipt = Promise.withResolvers<unknown>();
    chat_mocks.api_fetch.mockReturnValueOnce(receipt.promise);
    await view.key("ArrowUp");
    if (change === "history") await view.key("ArrowUp");
    await view.send();
    await vi.waitFor(() => expect(chat_mocks.api_fetch).toHaveBeenCalledOnce());
    const next = change === "edit" ? "新的输入" : "最早消息";
    if (change === "edit")
      await act(async () =>
        view
          .editor()
          .dispatch({ changes: { from: 0, to: view.editor().state.doc.length, insert: next } }),
      );
    else await view.key("ArrowUp");
    await act(async () => {
      receipt.resolve({ revision: 0, status: "accepted" });
      await view.sending();
    });
    expect(view.editor().state.doc.toString()).toBe(next);
    expect(view.store.get_input().draft.read().text).toBe(next);
    if (change === "history") {
      await view.key("ArrowDown");
      expect(view.editor().state.doc.toString()).toBe("更早消息");
    }
  });

  it("重新挂载恢复历史召回后的可见正文", async () => {
    const view = await create_sending_editor();
    await act(async () =>
      view.store.get_input().draft.write('原草稿 @upload_file("uploads/file.txt")'),
    );
    await view.key("ArrowUp");
    await view.remount();
    expect(view.editor().state.doc.toString()).toBe("历史消息");
    expect(view.store.get_input().draft.read().text).toBe("历史消息");
  });

  /** 同一挂载点复用真实编辑器，重渲染只替换公开输入与操作。 */
  async function render_editor(options: RenderEditorOptions = {}): Promise<HTMLDivElement> {
    default_input_state ??= create_input_state();
    return render_content(
      <EditorFixture
        options={{ ...options, input_state: options.input_state ?? default_input_state }}
      />,
    );
  }

  /** 真实 Store 与编辑器共同处理发送回执，传输由确定的回执隔离。 */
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
      pendingDecision: null,
      entries: [],
      skills: [],
      inputQueue: { paused: false, canSendNow: false, items: [] },
      doing: null,
      context: { tokens: null, compactable: false, limits: null },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      tokenSpeed: null,
      runOutput: null,
      exportedRoundId: null,
    };
    chat_mocks.api_get.mockReset().mockResolvedValue(snapshot);
    chat_mocks.api_fetch.mockReset().mockResolvedValue({ revision: 0, status: "accepted" });
    chat_mocks.open_event_stream.mockReset().mockReturnValue({ addEventListener() {}, close() {} });
    const store = new AgentChatStore(window.localStorage, vi.fn());
    onTestFinished(() => store.disconnect());
    store.connect();
    await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));
    let sending: Promise<void> | undefined;
    /** 实际订阅输入切片，受理后的草稿消费按生产组件的订阅路径刷新。 */
    function StoreProbe() {
      const input_state = useSyncExternalStore(store.subscribe_input, store.get_input);
      return (
        <EditorFixture
          options={{
            input_state,
            skills: [],
            on_submit: (message) => {
              sending = store.actions.send(message);
              // 用例等待原 Promise 验证结果，先登记观察者避免失败早于断言成为未处理拒绝。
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
      sending: () => {
        if (sending === undefined) throw new Error("缺少发送请求");
        return sending;
      },
      send: () => click_send(view),
      key: (key: string) => dispatch_key(get_editor(view).contentDOM, key),
      remount: async () => {
        await act(async () => root?.render(null));
        await render_content(<StoreProbe />);
      },
    };
  }

  /** 两类用例共享挂载与卸载，Store 订阅与纯草稿使用同一组件骨架。 */
  async function render_content(children: ReactNode): Promise<HTMLDivElement> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
    }
    root ??= createRoot(container);
    await act(async () => root?.render(children));
    return container;
  }
});

/** 公共编辑器夹具只提供操作按钮，输入由用例的草稿或真实 Store 提供。 */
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

/** 通过挂载的 DOM 取得真实编辑器实例。 */
function get_editor(container: HTMLElement): EditorView {
  const content = container.querySelector<HTMLElement>(".cm-content");
  const editor = content === null ? null : EditorView.findFromDOM(content);
  if (editor === null) throw new Error("缺少 CodeMirror 编辑器");
  return editor;
}

/** 组件测试只模拟草稿与历史读取契约，持久化责任由 Provider 和历史 helper 单独验证。 */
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

function image_references(...images: string[]): string {
  return images.map((id) => '@image("uploads/' + id + '.png")').join(" ");
}

/** 使用原生输入事件更新批注，经过 React 表单边界。 */
function set_textarea_value(textarea: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    textarea,
    value,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

/** 一次事务同步正文和光标。 */
async function set_document(editor: EditorView, text: string, head: number): Promise<void> {
  await act(async () => {
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: text },
      selection: EditorSelection.cursor(head),
    });
  });
}

/** 提交消费方提供的发送动作。 */
async function click_send(container: HTMLElement): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(".agent-composer__submit");
  if (button === null) throw new Error("缺少发送按钮");
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
}

/** 等待编辑器更新投影到 React 界面。 */
async function wait_for_element(container: HTMLElement, selector: string): Promise<HTMLElement> {
  let element: HTMLElement | null = null;
  await act(async () => {
    await vi.waitFor(() => {
      element = container.querySelector<HTMLElement>(selector);
      expect(element).not.toBeNull();
    });
  });
  if (element === null) throw new Error(`缺少元素：${selector}`);
  return element;
}

/** 分发编辑器按键并返回事件，以便验证快捷键是否接管默认行为。 */
async function dispatch_key(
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

/** 通过用户文件入口验证分流，正文拖放还要经过 CodeMirror 的事件接管。 */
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
    const target =
      source === "editor-drop" ? get_editor(view).contentDOM : view.querySelector("form")!;
    target.dispatchEvent(event);
  });
}
