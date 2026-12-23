import { AgentInputDraft } from "@frontend/app/session/agent/agent-input-draft";
import { api_upload } from "@frontend/app/desktop/desktop-api";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentComposer } from "./agent-composer";

vi.mock("./use-agent-mention-files", () => ({
  useAgentMentionFiles: () => ({ files: [], status: "idle" }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ locale: "zh-CN", t: (key: string) => key }),
}));

describe("AgentComposer", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let draft = new AgentInputDraft(api_upload);

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    draft = new AgentInputDraft(api_upload);
    vi.useRealTimers();
  });

  async function render(
    options: Partial<ComponentProps<typeof AgentComposer>> = {},
  ): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <TooltipProvider delay={0}>
          <AgentComposer
            placeholder="agent_page.input.placeholder"
            language_control={null}
            skills={[]}
            state="idle"
            stop_disabled={false}
            compacting={false}
            unavailable_reason={null}
            command={null}
            can_continue_queue={false}
            queue_full={false}
            context={{ tokens: null, compactable: false }}
            usage={{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }}
            model_selection={{
              snapshot: {
                models: [],
                providers: [],
                search_models: [],
                model_selection: {
                  agent: "",
                  agent_batch_translation: null,
                  agent_search: "deepseek",
                  agent_media: null,
                },
              },
              loading: false,
              updating: false,
              select_model: async () => {},
            }}
            input_state={{ revision: 0, draft, read_history: () => [], replace_history: () => {} }}
            on_files={vi.fn()}
            on_send={vi.fn()}
            on_agent_model_select={vi.fn()}
            on_stop={async () => {}}
            {...options}
          />
        </TooltipProvider>,
      ),
    );
    return container;
  }

  const get_editor = (el: HTMLElement) =>
    EditorView.findFromDOM(el.querySelector<HTMLElement>(".cm-content")!)!;
  const submit_btn = (el: HTMLElement) =>
    el.querySelector<HTMLButtonElement>(".agent-composer__submit")!;
  const set_doc = (editor: EditorView, text: string) =>
    act(async () =>
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: text },
        selection: EditorSelection.cursor(text.length),
      }),
    );

  it("运行态按草稿有无切换发送与停止、收尾/apply 禁用停止、压缩允许排队、暂停队列使用继续动作", async () => {
    const on_send = vi.fn();
    const on_stop = vi.fn(async () => undefined);
    const view = await render({ state: "running", compacting: true, on_send, on_stop });
    const editor = get_editor(view);

    await set_doc(editor, "继续补充");
    expect(submit_btn(view).getAttribute("aria-keyshortcuts")).toBe("Enter");
    await act(async () => submit_btn(view).click());
    expect(on_send).toHaveBeenCalledWith({ text: "继续补充" });

    await set_doc(editor, "");
    expect(submit_btn(view).hasAttribute("aria-keyshortcuts")).toBe(false);
    await act(async () => submit_btn(view).click());
    expect(on_stop).toHaveBeenCalledOnce();

    // apply 禁用停止 & stopping 禁用一切提交
    await render({ state: "running", stop_disabled: true, on_send, on_stop });
    expect(submit_btn(view).disabled).toBe(true);
    await render({ state: "stopping", on_send, on_stop });
    await set_doc(editor, "新草稿");
    expect(submit_btn(view).disabled).toBe(true);

    // 暂停队列空/非空草稿均走 continue 动作
    await set_doc(editor, "");
    await render({ can_continue_queue: true, on_send, on_stop });
    await act(async () => submit_btn(view).click());
    expect(on_send).toHaveBeenLastCalledWith({ text: "" });
    await set_doc(editor, "追加");
    await act(async () => submit_btn(view).click());
    expect(on_send).toHaveBeenLastCalledWith({ text: "追加" });
  });

  it("不可用、提交中与满队列禁用发送并保留 Enter 提示，恢复后可发送", async () => {
    vi.useFakeTimers();
    const on_send = vi.fn();
    const view = await render({ unavailable_reason: "runtime_busy", on_send });
    const editor = get_editor(view);
    await set_doc(editor, "草稿");

    for (const opts of [
      { unavailable_reason: "runtime_busy" as const },
      { command: "send" as const },
      { queue_full: true, state: "running" as const },
    ]) {
      await render({ ...opts, on_send });
      expect(submit_btn(view).disabled).toBe(true);
      expect(submit_btn(view).getAttribute("aria-keyshortcuts")).toBe("Enter");
      await act(async () => {
        submit_btn(view).click();
        editor.contentDOM.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
    }
    expect(on_send).not.toHaveBeenCalled();

    const trigger = view.querySelector<HTMLElement>(".agent-composer__submit-shell")!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toContain(
      "agent_page.queue.full",
    );

    await render({ on_send });
    await act(async () => submit_btn(view).click());
    expect(on_send).toHaveBeenCalledOnce();
  });

  it("运行中图片上传未完成时保持发送忙碌态", async () => {
    const upload = Promise.withResolvers<unknown>();
    draft = new AgentInputDraft(vi.fn().mockReturnValue(upload.promise));
    const view = await render({ state: "running" });

    let started!: Promise<void>;
    await act(async () => {
      started = draft.upload_images([new File([], "image.png")], vi.fn());
    });
    expect(submit_btn(view).disabled).toBe(true);
    expect(submit_btn(view).getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      draft.cancel_uploads();
      upload.resolve(undefined);
      await started;
    });
  });

  it("整块禁用态锁定编辑区与全部操作栏（含帮助按钮），同时保留既有草稿文本", async () => {
    const view = await render({ disabled: false, state: "running" });
    const editor = get_editor(view);
    await set_doc(editor, "保留中的主对话草稿");

    await render({ disabled: true, state: "running" });
    const form = view.querySelector<HTMLFormElement>(".agent-composer")!;
    expect(form.dataset.disabled).toBe("true");
    expect(form.querySelector(".agent-composer__editor")?.hasAttribute("inert")).toBe(true);
    expect(editor.state.readOnly).toBe(true);
    expect(editor.state.doc.toString()).toBe("保留中的主对话草稿");

    const buttons = [...view.querySelectorAll<HTMLButtonElement>(".agent-composer__footer button")];
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });
});
