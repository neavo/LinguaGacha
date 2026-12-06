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

type RenderComposerOptions = Partial<ComponentProps<typeof AgentComposer>>;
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

  it("空草稿禁用发送时保留提示，切换停止后移除发送绑定", async () => {
    vi.useFakeTimers();
    const view = await render_composer();
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit")!;
    expect(submit.disabled).toBe(true);
    expect(submit.getAttribute("aria-keyshortcuts")).toBe("Enter");
    const trigger = view.querySelector<HTMLElement>(".agent-composer__submit-shell")!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(document.querySelector('[role="tooltip"][data-open] kbd')?.textContent).toBe("Enter");
    await render_composer({ state: "running" });
    expect(submit.disabled).toBe(false);
    expect(submit.hasAttribute("aria-keyshortcuts")).toBe(false);
    const tooltip = document.querySelector('[role="tooltip"][data-open]');
    expect(tooltip?.textContent).toBe("agent_page.action.stop");
    expect(tooltip?.querySelector("kbd")).toBeNull();
  });

  it.each([
    { unavailable_reason: "runtime_busy" as const },
    { command: "send" as const },
    { queue_full: true, state: "running" as const },
  ])("发送暂不可用时保留绑定和 Tooltip：%j", async (options) => {
    vi.useFakeTimers();
    const on_send = vi.fn();
    const view = await render_composer({ ...options, on_send });
    const editor = get_editor(view);
    // 提交命令会锁定编辑，但外部草稿同步仍可恢复同一正文。
    await set_document(editor, "草稿", 2);
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit")!;
    expect(submit.disabled).toBe(true);
    expect(submit.getAttribute("aria-keyshortcuts")).toBe("Enter");
    await act(async () => {
      submit.click();
      editor.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(on_send).not.toHaveBeenCalled();
    const trigger = view.querySelector<HTMLElement>(".agent-composer__submit-shell")!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    const tooltip = document.querySelector('[role="tooltip"][data-open]');
    expect(tooltip?.textContent).toContain("agent_page.action.send");
    expect(tooltip?.querySelector("kbd")?.textContent).toBe("Enter");
    if ("unavailable_reason" in options)
      expect(tooltip?.textContent).toContain("agent_page.unavailable.runtime_busy");
    if ("queue_full" in options) expect(tooltip?.textContent).toContain("agent_page.queue.full");
    await render_composer({ on_send });
    expect(submit.disabled).toBe(false);
    await click_send(view);
    expect(on_send).toHaveBeenCalledOnce();
  });
  it("会话状态控制发送、停止和收尾期间的禁用", async () => {
    const on_send = vi.fn();
    const on_stop = vi.fn(async () => undefined);
    const view = await render_composer({ state: "running", on_send, on_stop });
    const editor = get_editor(view);
    await set_document(editor, "继续补充", 4);
    expect(view.querySelector(".agent-composer__submit")?.getAttribute("aria-keyshortcuts")).toBe(
      "Enter",
    );
    expect(editor.state.readOnly).toBe(false);
    await click_send(view);
    expect(on_send).toHaveBeenCalledWith({ text: "继续补充" });
    expect(on_stop).not.toHaveBeenCalled();
    await set_document(editor, "", 0);
    expect(view.querySelector(".agent-composer__submit")?.hasAttribute("aria-keyshortcuts")).toBe(
      false,
    );
    await click_send(view);
    expect(on_stop).toHaveBeenCalledOnce();
    expect(on_send).toHaveBeenCalledOnce();
    await render_composer({ state: "stopping", on_send, on_stop });
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit");
    expect(submit?.disabled).toBe(true);
    await click_send(view);
    await set_document(editor, "新的草稿", 4);
    expect(submit?.disabled).toBe(true);
    await click_send(view);
    expect(on_stop).toHaveBeenCalledOnce();
    expect(on_send).toHaveBeenCalledOnce();
  });

  it("运行中上传首张图片时保持发送忙碌态", async () => {
    const upload = Promise.withResolvers<unknown>();
    draft = new AgentInputDraft(vi.fn().mockReturnValue(upload.promise));
    const view = await render_composer({ state: "running" });
    let started!: Promise<void>;
    await act(async () => {
      started = draft.upload_images([new File([], "image.png")], vi.fn());
    });
    const button = view.querySelector<HTMLButtonElement>(".agent-composer__submit")!;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("agent_page.action.send");
    await act(async () => {
      draft.cancel_uploads();
      upload.resolve(undefined);
      await started;
    });
  });

  it("消息队列已满时禁用新增发送并显示容量提示", async () => {
    const on_send = vi.fn();
    const view = await render_composer({ state: "running", queue_full: true, on_send });
    await set_document(get_editor(view), "继续补充", 4);
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit");
    expect(submit?.disabled).toBe(true);
    expect(submit?.getAttribute("aria-label")).toContain("agent_page.queue.full");

    await act(async () => submit?.click());
    expect(on_send).not.toHaveBeenCalled();

    await render_composer({ can_continue_queue: true, queue_full: true, on_send });
    await set_document(get_editor(view), "追加消息", 4);
    expect(view.querySelector<HTMLButtonElement>(".agent-composer__submit")?.disabled).toBe(true);
  });

  it("暂停队列有无草稿都使用继续动作", async () => {
    const on_send = vi.fn();
    const view = await render_composer({ can_continue_queue: true, on_send });
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit");
    expect(submit?.disabled).toBe(false);
    expect(submit?.getAttribute("aria-label")).toBe("agent_page.action.continue");
    await click_send(view);
    expect(on_send).toHaveBeenLastCalledWith({ text: "" });

    await set_document(get_editor(view), "追加消息", 4);
    expect(submit?.getAttribute("aria-label")).toBe("agent_page.action.continue");
    await click_send(view);
    expect(on_send).toHaveBeenLastCalledWith({ text: "追加消息" });
  });

  it("apply 运行期间禁用停止", async () => {
    const on_stop = vi.fn(async () => undefined);
    const view = await render_composer({ state: "running", stop_disabled: true, on_stop });
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit");

    expect(submit?.disabled).toBe(true);
    await act(async () => submit?.click());
    expect(on_stop).not.toHaveBeenCalled();
  });

  it("压缩期间允许有效草稿排队", async () => {
    const on_send = vi.fn();
    const on_stop = vi.fn(async () => undefined);
    const view = await render_composer({ state: "running", compacting: true, on_send, on_stop });
    const editor = get_editor(view);
    await set_document(editor, "继续补充", 4);
    const submit = view.querySelector<HTMLButtonElement>(".agent-composer__submit");
    expect(editor.state.readOnly).toBe(false);
    expect(submit?.disabled).toBe(false);
    await act(async () => submit?.click());
    expect(on_stop).not.toHaveBeenCalled();
    expect(on_send).toHaveBeenCalledWith({ text: "继续补充" });
  });

  /** 复用草稿和挂载实例，观察任务状态变化对发送与停止的影响。 */
  async function render_composer(options: RenderComposerOptions = {}): Promise<HTMLDivElement> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
    }
    root ??= createRoot(container);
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
            context={{ tokens: null, compactable: false, limits: null }}
            usage={{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }}
            model_selection={{
              snapshot: {
                models: [],
                providers: [],
                search_models: [],
                model_selection: {
                  agent: "",
                  agent_batch_translation: null,
                  agent_search: "deepseek" as const,
                  agent_media: null,
                },
              },
              loading: false,
              updating: false,
              select_model: async () => {},
            }}
            input_state={{
              revision: 0,
              draft,
              read_history: () => [],
              replace_history: () => {},
            }}
            on_send={vi.fn()}
            on_agent_model_select={vi.fn()}
            approval_mode="manual"
            approval_disabled={false}
            on_approval_mode_change={vi.fn()}
            on_stop={async () => {}}
            {...options}
          />
        </TooltipProvider>,
      ),
    );
    return container;
  }
});

/** 取得真实编辑器实例以输入任务草稿。 */
function get_editor(container: HTMLElement): EditorView {
  const content = container.querySelector<HTMLElement>(".cm-content");
  const editor = content === null ? null : EditorView.findFromDOM(content);
  if (editor === null) throw new Error("缺少 CodeMirror 编辑器");
  return editor;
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

/** 从可见主按钮触发当前任务动作。 */
async function click_send(container: HTMLElement): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(".agent-composer__submit");
  if (button === null) throw new Error("缺少发送按钮");
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
}
