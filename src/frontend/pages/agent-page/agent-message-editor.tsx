import {
  format_agent_reference,
  read_agent_image_paths,
  type AgentReference,
  type AgentResponseAnnotation,
} from "@shared/agent-reference";
import {
  resolve_raster_image_extension,
  resolve_workspace_image_mime,
  SUPPORTED_RASTER_IMAGE_MIMES,
} from "@shared/image-formats";
import { encode_agent_workspace_path } from "@shared/agent-workspace-file";
import {
  normalize_source_paths,
  read_file_path,
  read_file_paths,
} from "@frontend/app/desktop/source-paths";
import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useAgentMentionFiles } from "./use-agent-mention-files";
import {
  type JSX,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
  type RefObject,
  type ReactNode,
} from "react";
import { Icon, Paperclip, SquareChevronRight } from "lucide-react";

import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, drawSelection, keymap, placeholder } from "@codemirror/view";

import { type AgentMessageInput, type AgentSkillSnapshot } from "@shared/agent";
import { AGENT_IMAGE_MAX_COUNT } from "@shared/agent-image";
import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipTarget } from "@frontend/widgets/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import {
  resolve_app_editor_readonly_extensions,
  resolve_app_editor_theme_extensions,
} from "@frontend/widgets/app-editor/app-editor-code-mirror";
import { useWindowDeactivation } from "@frontend/widgets/interactions/use-window-deactivation";
import type { AgentInputState } from "@frontend/app/session/agent/agent-chat-context";
import {
  create_agent_mention_candidates,
  type AgentMentionCandidate,
  type AgentMentionInstruction,
} from "./agent-mention";
import { FileDropTarget } from "@frontend/widgets/interactions/file-drop-target";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppDropdownMenuTrigger,
  AppDropdownMenuSeparator,
} from "@frontend/widgets/app-dropdown-menu";
import { useAgentReferenceAction } from "./use-agent-reference-action";
import { agent_reference_icons } from "./agent-reference-display";
import { AgentReferenceAnnotationPopover } from "./agent-response-annotation";
import { AgentImageTooltipContent, AgentReferenceFloatingTooltip } from "./agent-reference-tooltip";
import {
  find_mention_token,
  mention_tokens_field,
  read_token_reference,
  resolve_token_range,
} from "./agent-reference-widget";

/** 光标前当前 @ 查询范围。 */
type MentionQuery = {
  from: number;
  to: number;
  text: string;
};

/** 指令入口代写的查询前缀。`at` 记录其中 `@` 的位置。 */
type InstructionTrigger = Readonly<{ from: number; at: number; text: string }>;

/** 页面动作通过编辑器事务同步草稿，选区与焦点由 CodeMirror 管理。 */
export type AgentMessageEditorHandle = {
  append_draft: (text: string, selection?: Readonly<{ from: number; to: number }>) => boolean;
  add_response_annotation: (annotation: AgentResponseAnnotation) => void;
  insert_files: (files: readonly File[]) => void;
  focus: () => void;
};

type AgentEditorState = { has_content: boolean; uploads_pending: boolean };

type AgentMessageEditorProps = {
  ref?: Ref<AgentMessageEditorHandle> | undefined;
  on_files?: ((files: readonly File[]) => void) | undefined; // 主对话接管文件输入和整页拖放，原位编辑仅在本地插入。
  presentation?: "composer" | "inline" | undefined;
  role?: "user" | "assistant" | undefined;
  read_only: boolean;
  disabled?: boolean | undefined; // 页面级整块禁用态（如只读子代理视图），沉降表面并阻断编辑区交互
  placeholder?: string | undefined; // 主输入由页面提供工程提示，原位编辑沿用角色文案。
  skills: readonly AgentSkillSnapshot[];
  instructions?: readonly AgentMentionInstruction[] | undefined;
  input_state: AgentInputState;
  on_submit: (message: AgentMessageInput) => void;
  on_cancel?: (() => void) | undefined;
  /** 编辑器提供文件与指令入口，消费方统一排列动作并决定提交权限。 */
  render_actions: (
    state: AgentEditorState,
    add_file: ReactNode,
    open_instructions: ReactNode,
  ) => {
    can_submit: boolean;
    actions: ReactNode;
    submit: ReactNode;
  };
};

/** 历史导航保留浏览位置，正文变化始终交给共享草稿。 */
const input_history_navigation_annotation = Annotation.define<boolean>();
const input_history_navigation_annotations = [
  Transaction.addToHistory.of(false),
  input_history_navigation_annotation.of(true),
];
/** 草稿回填沿用当前事实，并退出 CodeMirror 的撤销记录。 */
const input_state_sync_annotations = [Transaction.addToHistory.of(false)];

// 三个 Compartment 只承接运行期配置，不参与草稿事实。
const theme_compartment = new Compartment();
const read_only_compartment = new Compartment();
const placeholder_compartment = new Compartment();
const FILE_CLICK_MAX_DISTANCE_PX = 4; // 区分点击和从引用块开始的拖选。
const REFERENCE_HOVER_DELAY_MS = 120; // 与全局 TooltipProvider 保持一致的悬停延迟。

/** 主输入与原位编辑共享正文引用和键盘交互。 */

export function AgentMessageEditor(props: AgentMessageEditorProps): JSX.Element {
  const { locale, t } = useI18n();
  const { resolved_theme } = useAppearance();
  const inline = props.presentation === "inline";
  const assistant_editing = props.role === "assistant";
  const placeholder_text =
    props.placeholder ??
    t(
      assistant_editing
        ? "agent_page.input.edit_assistant_placeholder"
        : "agent_page.input.placeholder",
    );
  const host_ref = useRef<HTMLDivElement | null>(null);
  const form_ref = useRef<HTMLFormElement | null>(null);
  const file_input_ref = useRef<HTMLInputElement | null>(null);
  const menu_ref = useRef<HTMLDivElement | null>(null);
  const view_ref = useRef<EditorView | null>(null);
  const retained_editor = useRef<{ state: EditorState; focused: boolean } | null>(null); // React 重连编辑器时恢复选区、撤销历史与焦点。
  const last_query_key_ref = useRef("");
  const instruction_trigger_ref = useRef<InstructionTrigger | null>(null); // 用户尚未接管的代写 @
  // 草稿拥有当前正文，历史浏览只缓存列表与原正文。
  const input_history_navigation_ref = useRef<{
    texts: readonly string[]; // 本次浏览沿用固定顺序，回执更新历史时继续使用
    index: number;
    original_text: string;
  } | null>(null);
  const draft = useSyncExternalStore(
    props.input_state.draft.subscribe,
    props.input_state.draft.read,
  );
  const [mention_query, set_mention_query] = useState<MentionQuery | null>(null);
  const uploads_pending = draft.pending_uploads > 0;
  const [menu_index_override, set_menu_index_override] = useState<number | null>(null); // 用户键盘或悬停选中的候选项索引，查询变化时清空
  const [instruction_menu_default, set_instruction_menu_default] = useState(false); // 指令入口刚打开时默认定位到指令组起点
  const [menu_suppressed, set_menu_suppressed] = useState(false);
  const [reference_menu, set_reference_menu] = useState<{
    x: number;
    y: number;
    node: HTMLElement;
    reference: AgentReference;
  } | null>(null); // 右键引用块弹出菜单的屏幕坐标与目标锚点
  const [annotation, set_annotation] = useState<{
    node: HTMLElement;
    reference: Extract<AgentReference, { kind: "annotation" }>;
  } | null>(null); // 当前打开的批注编辑/查看浮层锚点
  const [hovered_reference, set_hovered_reference] = useState<{
    node: HTMLElement;
    reference: AgentReference;
  } | null>(null); // 当前悬停的引用块 DOM 锚点与结构化引用
  const clear_hover_ref = useRef<() => void>(() => undefined); // 编辑器只创建一次，由外部事件与窗口失活共用唯一清理入口
  useWindowDeactivation(() => clear_hover_ref.current());
  const reference_action = useAgentReferenceAction();

  const disabled = props.disabled === true; // 整块视觉与交互禁用态，区别于瞬时只读锁
  const editor_read_only = props.read_only || disabled; // 统一阻断编辑、补全与删除等写操作
  // 切入整块禁用态时立即收起引用菜单、批注浮层与悬停提示，防止浮层残留到只读视图上。
  if (disabled) {
    if (reference_menu !== null) set_reference_menu(null);
    if (annotation !== null) set_annotation(null);
    if (hovered_reference !== null) set_hovered_reference(null);
  }

  const mention_query_text = mention_query?.text;
  const file_query = useAgentMentionFiles(
    !assistant_editing && mention_query_text !== undefined && !editor_read_only && !menu_suppressed,
    uploads_pending,
  );
  const candidate_groups =
    assistant_editing || mention_query_text === undefined
      ? { skills: [], files: [], instructions: [] }
      : create_agent_mention_candidates({
          query: mention_query_text,
          locale,
          skills: props.skills,
          files: file_query.files,
          instructions: props.instructions ?? [],
        });
  const menu_groups = ["skills", "instructions", "files"] as const; // 渲染与键盘导航共用顺序。
  const matching_candidates = menu_groups.flatMap((group) => candidate_groups[group]);
  const instruction_start = matching_candidates.findIndex(
    (candidate) => candidate.kind === "instruction",
  );
  useAgentComposerHighlight(form_ref, !inline && !editor_read_only);
  const menu_open =
    !assistant_editing && mention_query !== null && !editor_read_only && !menu_suppressed;
  const default_menu_index =
    instruction_menu_default && instruction_start >= 0 ? instruction_start : 0;
  const menu_index = Math.max(
    0,
    Math.min(menu_index_override ?? default_menu_index, matching_candidates.length - 1),
  );
  const has_sendable_content = draft.text.trim() !== "";
  const can_append_files = !editor_read_only && !assistant_editing;
  const actions = props.render_actions(
    { has_content: has_sendable_content, uploads_pending },
    !assistant_editing ? (
      <AppButton
        type="button"
        size="sm"
        variant="ghost"
        disabled={!can_append_files}
        onClick={() => file_input_ref.current?.click()}
      >
        <Paperclip aria-hidden="true" />
        <span>{t("agent_page.action.add_file")}</span>
      </AppButton>
    ) : null,
    !assistant_editing && props.instructions !== undefined ? (
      <AppButton
        type="button"
        size="sm"
        variant="ghost"
        disabled={editor_read_only}
        onMouseDown={(event) => event.preventDefault()} // 阻止抢焦点，避免先触发编辑器 blur 再被 click 重开。
        onClick={toggle_instruction_menu}
      >
        <SquareChevronRight aria-hidden="true" />
        <span>{t("agent_page.action.common_instructions")}</span>
      </AppButton>
    ) : null,
  );
  const input_revision = props.input_state.revision;

  // 编辑器只创建一次，首次配置与运行期扩展回调通过 Effect Event 读取最新 props 与状态。
  const read_initial_editor_config = useEffectEvent(() => ({
    theme: resolved_theme,
    read_only: editor_read_only,
    placeholder: placeholder_text,
  }));
  const is_hover_suppressed = useEffectEvent(
    (): boolean => reference_menu !== null || annotation !== null,
  );
  const run_reference_click = useEffectEvent(
    (node: HTMLElement, reference: AgentReference): boolean =>
      reference_action.run_primary(reference, () => {
        if (reference.kind === "annotation") set_annotation({ node, reference });
      }),
  );
  const write_draft_text = useEffectEvent((text: string): void => {
    props.input_state.draft.write(text);
  });
  const handle_arrow_down = useEffectEvent((view: EditorView): boolean =>
    inline ? false : menu_open ? navigate_mention_menu(1) : navigate_input_history(view, "newer"),
  );
  const handle_arrow_up = useEffectEvent((view: EditorView): boolean =>
    inline ? false : menu_open ? navigate_mention_menu(-1) : navigate_input_history(view, "older"),
  );
  const handle_escape = useEffectEvent((): boolean => {
    if (menu_open) {
      set_menu_suppressed(true);
      return true;
    }
    const cancel_edit = editor_read_only ? undefined : props.on_cancel;
    if (!inline || cancel_edit === undefined) return false;
    cancel_edit();
    return true;
  });
  const handle_enter = useEffectEvent((view: EditorView): boolean => {
    if (view.composing) return true;
    const candidate = matching_candidates[menu_index];
    if (menu_open && candidate !== undefined) {
      select_candidate(candidate);
    } else submit();
    return true;
  });

  useEffect(() => {
    const host = host_ref.current;
    if (host === null) return;
    const initial_config = read_initial_editor_config();
    let reference_press: { node: HTMLElement; x: number; y: number } | null = null;
    // 光标查询变化才更新候选菜单，正文直接同步到共享草稿。
    const update_mention_query = (state: EditorState): void => {
      const query = find_mention_query(state);
      const query_key =
        query === null ? "" : `${query.from.toString()}:${query.to.toString()}:${query.text}`;
      if (query_key !== last_query_key_ref.current) {
        last_query_key_ref.current = query_key;
        const trigger = instruction_trigger_ref.current;
        set_menu_index_override(null);
        set_instruction_menu_default(
          trigger !== null && query !== null && query.from === trigger.at && query.text === "",
        );
        set_menu_suppressed(false);
        set_mention_query(query);
      }
    };
    const editor = new EditorView({
      parent: host,
      state:
        retained_editor.current?.state ??
        EditorState.create({
          extensions: [
            theme_compartment.of(
              resolve_app_editor_theme_extensions(initial_config.theme, "plain"),
            ),
            read_only_compartment.of(
              resolve_app_editor_readonly_extensions(initial_config.read_only),
            ),
            placeholder_compartment.of(placeholder(initial_config.placeholder)),
            mention_tokens_field,
            drawSelection(),
            history(),
            EditorView.lineWrapping,
            EditorView.domEventHandlers({
              blur: () => set_menu_suppressed(true),
              keydown: (event) => event.key === "Enter" && event.isComposing,
              mousedown: (event) => {
                const node = find_mention_token(event);
                reference_press =
                  event.button === 0 && node !== null
                    ? { node, x: event.clientX, y: event.clientY }
                    : null;
                return false; // 让 CodeMirror 照常处理光标和拖选。
              },
              click: (event, view) => {
                const press = reference_press;
                reference_press = null;
                if (
                  event.button !== 0 ||
                  press === null ||
                  press.node !== find_mention_token(event) ||
                  !view.state.selection.main.empty ||
                  Math.hypot(event.clientX - press.x, event.clientY - press.y) >
                    FILE_CLICK_MAX_DISTANCE_PX
                )
                  return false;
                const reference = read_token_reference(press.node);
                if (reference === undefined) return false;
                return run_reference_click(press.node, reference);
              },
              contextmenu: (event, view) => {
                const node = find_mention_token(event);
                // 选区的编辑命令由 Electron 原生菜单承接。
                if (node === null || !view.state.selection.main.empty) return false;
                const reference = read_token_reference(node);
                if (reference === undefined) return false;
                set_reference_menu({ x: event.clientX, y: event.clientY, node, reference });
                return true;
              },
              // 跳过 CodeMirror 的文件读取，让事件冒泡到所在区域的 FileDropTarget。
              drop: (event) => event.dataTransfer?.types.includes("Files") ?? false,
            }),
            keymap.of([
              {
                key: "ArrowDown",
                run: (view) => handle_arrow_down(view),
              },
              {
                key: "ArrowUp",
                run: (view) => handle_arrow_up(view),
              },
              {
                key: "Escape",
                run: () => handle_escape(),
              },
              {
                key: "Enter",
                run: (view) => handle_enter(view),
              },
              ...defaultKeymap,
              ...historyKeymap,
            ]),
            EditorView.updateListener.of((update) => {
              const { docChanged, selectionSet, state, transactions } = update;
              if (docChanged || selectionSet) {
                if (docChanged) {
                  clear_hover_ref.current();
                  const from_history = transactions.every(
                    (transaction) =>
                      transaction.annotation(input_history_navigation_annotation) === true,
                  );
                  if (!from_history) input_history_navigation_ref.current = null;
                  write_draft_text(state.doc.toString());
                }
                update_mention_query(state);
              }
            }),
          ],
        }),
    });
    editor.contentDOM.setAttribute("aria-label", initial_config.placeholder);
    editor.contentDOM.setAttribute("aria-multiline", "true");
    editor.contentDOM.setAttribute("spellcheck", "false");
    const hover_listeners = new AbortController();
    let active_hover_node: HTMLElement | null = null; // 已显示的悬停锚点，跨胶囊移动时直接切换
    let pending_hover_node: HTMLElement | null = null; // 正在等待延迟触发的候选锚点
    let hover_timer: number | null = null;
    const clear_hover = (): void => {
      if (hover_timer !== null) {
        window.clearTimeout(hover_timer);
        hover_timer = null;
      }
      pending_hover_node = null;
      if (active_hover_node !== null) {
        active_hover_node = null;
        set_hovered_reference(null);
      }
    };
    clear_hover_ref.current = clear_hover;
    // 委托监听编辑器内原生引用块 DOM，统一交由外层单实例 Base UI Tooltip 渲染。
    const handle_hover_move = (event: MouseEvent): void => {
      if (is_hover_suppressed() || !editor.state.selection.main.empty) {
        clear_hover();
        return;
      }
      const node = find_mention_token(event);
      const reference = node === null ? undefined : read_token_reference(node);
      if (node === null || reference === undefined) {
        clear_hover();
        return;
      }
      if (active_hover_node === node) return;
      if (active_hover_node !== null) {
        pending_hover_node = null;
        active_hover_node = node;
        set_hovered_reference({ node, reference });
        return;
      }
      if (pending_hover_node === node) return;
      if (hover_timer !== null) window.clearTimeout(hover_timer);
      pending_hover_node = node;
      hover_timer = window.setTimeout(() => {
        hover_timer = null;
        if (pending_hover_node !== node || is_hover_suppressed()) return;
        pending_hover_node = null;
        active_hover_node = node;
        set_hovered_reference({ node, reference });
      }, REFERENCE_HOVER_DELAY_MS);
    };
    const listener_options = { signal: hover_listeners.signal };
    editor.dom.addEventListener("mousemove", handle_hover_move, listener_options);
    editor.dom.addEventListener("mouseleave", clear_hover, listener_options);
    editor.dom.addEventListener("mousedown", clear_hover, listener_options);
    editor.dom.addEventListener("contextmenu", clear_hover, listener_options);
    editor.scrollDOM.addEventListener("scroll", clear_hover, {
      ...listener_options,
      passive: true,
    });
    view_ref.current = editor;
    if (retained_editor.current?.focused) editor.focus();
    update_mention_query(editor.state);
    return () => {
      hover_listeners.abort();
      clear_hover();
      clear_hover_ref.current = () => undefined;
      retained_editor.current = { state: editor.state, focused: editor.hasFocus };
      editor.destroy();
      view_ref.current = null;
    };
  }, []);

  useEffect(() => {
    const view = view_ref.current;
    if (view === null) return;
    const current = props.input_state.draft.read();
    if (view.state.doc.toString() === current.text) return;
    write_agent_message_text(view, current.text, input_state_sync_annotations);
  }, [props.input_state, input_revision, draft.text]);

  useEffect(() => {
    const draft = props.input_state.draft;
    return draft.bind_reference_insertion((marker) => {
      const view = view_ref.current;
      if (view === null || view.state.readOnly || view.state.doc.toString() !== draft.read().text)
        return false;
      insert_reference_text(view, marker, false);
      return true;
    });
  }, [props.input_state.draft]);

  useEffect(() => {
    view_ref.current?.dispatch({
      effects: theme_compartment.reconfigure(
        resolve_app_editor_theme_extensions(resolved_theme, "plain"),
      ),
    });
  }, [resolved_theme]);

  useEffect(() => {
    const view = view_ref.current;
    if (view === null) return;
    view.dispatch({
      effects: read_only_compartment.reconfigure(
        resolve_app_editor_readonly_extensions(editor_read_only),
      ),
    });
  }, [editor_read_only]);

  useEffect(() => {
    const view = view_ref.current;
    if (view === null) return;
    view.dispatch({
      effects: placeholder_compartment.reconfigure(placeholder(placeholder_text)),
    });
    view.contentDOM.setAttribute("aria-label", placeholder_text);
  }, [placeholder_text]);

  useEffect(() => {
    const content = view_ref.current?.contentDOM;
    if (content === undefined) return;
    content.setAttribute("role", "combobox");
    content.setAttribute("aria-haspopup", "listbox");
    content.setAttribute("aria-expanded", menu_open ? "true" : "false");
    if (menu_open) {
      content.setAttribute("aria-controls", "agent-mention-menu");
      if (matching_candidates[menu_index] === undefined) {
        content.removeAttribute("aria-activedescendant");
      } else {
        content.setAttribute(
          "aria-activedescendant",
          `agent-mention-option-${menu_index.toString()}`,
        );
      }
    } else {
      content.removeAttribute("aria-controls");
      content.removeAttribute("aria-activedescendant");
    }
  }, [matching_candidates, menu_index, menu_open]);

  /** `aria-activedescendant` 不移动焦点，键盘活动项需要显式滚入视野。 */
  function scroll_mention_candidate_into_view(index: number): void {
    menu_ref.current
      ?.querySelector<HTMLElement>(`#agent-mention-option-${index.toString()}`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  const scroll_active_candidate_into_view = useEffectEvent((): void => {
    scroll_mention_candidate_into_view(menu_index);
  });

  useEffect(() => {
    if (menu_open) scroll_active_candidate_into_view();
  }, [mention_query_text, menu_open]);

  // 指令入口代写的 @ 只在菜单打开期间暂存：用户输入筛选后转为普通正文，未输入即关闭则撤回。
  useEffect(() => {
    const trigger = instruction_trigger_ref.current;
    const view = view_ref.current;
    if (trigger === null || view === null) return;
    if (menu_open && mention_query?.from === trigger.at) {
      if (mention_query.text !== "") instruction_trigger_ref.current = null;
      else if (instruction_start >= 0) {
        menu_ref.current
          ?.querySelector('[aria-labelledby="agent-mention-instructions-label"]')
          ?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      return;
    }
    instruction_trigger_ref.current = null;
    const to = trigger.from + trigger.text.length;
    if (view.state.sliceDoc(trigger.from, to) !== trigger.text) return;
    view.dispatch({
      changes: { from: trigger.from, to },
      annotations: Transaction.addToHistory.of(false),
    });
  }, [instruction_start, mention_query, menu_open]);

  /** 引用写入正文。指令移除查询后立即执行。 */
  function select_candidate(candidate: AgentMentionCandidate): void {
    const view = view_ref.current;
    const query = view === null ? null : find_mention_query(view.state);
    if (view === null || query === null) return;
    if (candidate.kind === "instruction" && candidate.disabled) return;
    const trigger = instruction_trigger_ref.current;
    instruction_trigger_ref.current = null; // 选中后的正文由候选自身决定，不再撤回入口代写的 @
    if (candidate.kind === "instruction") {
      // 入口补写的前导空格随筛选文本一并移除，正文恢复原样。
      const from = trigger?.at === query.from ? trigger.from : query.from;
      view.dispatch({
        changes: { from, to: query.to, insert: "" },
        selection: EditorSelection.cursor(from),
      });
      set_menu_suppressed(false);
      candidate.execute();
      view.focus();
      return;
    }
    const text = `${candidate.insertText} `;
    view.dispatch({
      changes: { from: query.from, to: query.to, insert: text },
      selection: EditorSelection.cursor(query.from + text.length),
    });
    set_menu_suppressed(false);
    view.focus();
  }

  /** 超限批次中的本机图片保留为路径。剪贴板图片只能使用剩余视觉额度。 */
  const insert_files = (files: readonly File[]): void => {
    const view = view_ref.current;
    if (!can_append_files || view === null) return;
    const images: File[] = [];
    const other_files: File[] = [];
    for (const file of files) {
      const is_image =
        SUPPORTED_RASTER_IMAGE_MIMES.has(file.type) ||
        resolve_raster_image_extension(file.name) !== null;
      (is_image ? images : other_files).push(file);
    }
    const draft = props.input_state.draft;
    const { text, pending_uploads } = draft.read();
    const remaining = Math.max(
      0,
      AGENT_IMAGE_MAX_COUNT - read_agent_image_paths(text).size - pending_uploads,
    );
    const { paths, skipped } = read_file_paths(other_files);
    let uploads = images;
    if (images.length > remaining) {
      const clipboard_images = images.filter((image) => {
        const path = read_file_path(image);
        if (path === null) return true;
        paths.push(path);
        return false;
      });
      uploads = clipboard_images.slice(0, remaining);
      if (uploads.length < clipboard_images.length)
        push_toast(
          "warning",
          t("agent_page.upload.image_limit", { count: AGENT_IMAGE_MAX_COUNT.toString() }),
        );
    }
    const normalized_paths = normalize_source_paths(paths);
    if (normalized_paths.length > 0) {
      insert_reference_text(
        view,
        normalized_paths.map((path) => format_agent_reference({ kind: "file", path })).join(" "),
      );
    }
    void draft.upload_images(uploads, (error) =>
      push_error_toast(t("agent_page.upload.failed"), error),
    );
    if (skipped.length > 0)
      push_toast("warning", t("agent_page.error.invalid_file_path"), {
        description: skipped.join("\n"),
      });
  };

  /** 在重置选择框或结束粘贴事件前取出文件，只读时也禁止触发工程预览。 */
  function handle_files(files: FileList | null): void {
    if (!can_append_files || !files?.length) return;
    const receive = props.on_files ?? insert_files;
    receive(Array.from(files));
  }

  const menu =
    reference_menu === null
      ? null
      : reference_action.build_menu(reference_menu.reference, () => {
          if (reference_menu.reference.kind === "annotation")
            set_annotation({ node: reference_menu.node, reference: reference_menu.reference });
        });

  /** 删除和编辑各占一次撤销，浮层只保留锚点并在写入时实时解析最新区间。 */
  function change_reference(node: HTMLElement, insert: string): void {
    const view = view_ref.current;
    if (view === null || view.state.readOnly) return;
    const range = resolve_token_range(view, node);
    if (range === null) return;
    const { from, to } = range;
    // 删除块时顺手清理两侧重复空格或行首残留单空格。
    const remove_space =
      insert === "" &&
      view.state.sliceDoc(to, to + 1) === " " &&
      (from === view.state.doc.lineAt(from).from || view.state.sliceDoc(from - 1, from) === " ");
    view.dispatch({
      changes: { from, to: to + Number(remove_space), insert },
      selection: EditorSelection.cursor(from + insert.length),
      annotations: isolateHistory.of("full"),
    });
    view.focus();
  }

  useImperativeHandle(props.ref, () => ({
    insert_files,
    /** 预置指令只追加正文。编辑锁阻止写入时返回 `false`，供解锁后重试。 */
    append_draft(text, selection) {
      const view = view_ref.current;
      if (view === null || editor_read_only) return false;
      const base = view.state.doc.toString().trim();
      const offset = base === "" ? 0 : base.length + 1; // 请求选区相对预置正文，需加上已有正文与换行的长度。
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: base === "" ? text : `${base}\n${text}`,
        },
        selection: selection
          ? EditorSelection.range(offset + selection.from, offset + selection.to)
          : EditorSelection.cursor(offset + text.length),
        scrollIntoView: true, // 长草稿追加后将新内容带入可视区。
        annotations: isolateHistory.of("full"), // 预置指令单独撤销，避免连带撤销前后输入。
      });
      view.focus();
      return true;
    },
    add_response_annotation(annotation) {
      const view = view_ref.current;
      if (view === null || view.state.readOnly || assistant_editing) return;
      insert_reference_text(view, format_agent_reference({ kind: "annotation", ...annotation }));
    },
    /** 页面动作完成后将焦点交回当前编辑器。 */
    focus() {
      view_ref.current?.focus();
    },
  }));

  /** 编辑器提交当前草稿。`AgentChatStore` 在受理后原子更新历史与草稿。 */
  function submit(): void {
    const view = view_ref.current;
    if (view === null || !actions.can_submit) return;
    const draft = props.input_state.draft.read();
    if (draft.pending_uploads > 0) return;
    props.on_submit({ text: draft.text.trim() });
  }

  return (
    <form
      ref={form_ref}
      className={`agent-operation-surface agent-composer${inline ? " agent-composer--inline" : ""}`}
      data-disabled={disabled ? "true" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onPasteCapture={(event) => {
        // 在 CodeMirror 插入附带文本前接收文件，纯文本仍由编辑器处理。
        if (event.clipboardData.files.length === 0) return;
        event.preventDefault();
        handle_files(event.clipboardData.files);
      }}
    >
      {props.on_files === undefined ? (
        <FileDropTarget
          label={t("app.drop.release")}
          target_ref={form_ref}
          enabled={can_append_files}
          on_files={insert_files}
        />
      ) : null}
      {menu_open && (
        <div ref={menu_ref} id="agent-mention-menu" className="agent-mention-menu" role="listbox">
          {menu_groups.map((group) => {
            const candidates = candidate_groups[group];
            const file_status = group === "files" ? file_query.status : null;
            if (candidates.length === 0 && file_status !== "loading" && file_status !== "error")
              return null;
            const start = matching_candidates.findIndex((candidate) => candidate === candidates[0]); // 空组没有候选，不消费索引。
            const label_id = `agent-mention-${group}-label`;
            return (
              <div
                key={group}
                className="agent-mention-menu__group"
                role="group"
                aria-labelledby={label_id}
              >
                <div id={label_id} className="agent-mention-menu__group-label">
                  {t(`agent_page.mention.groups.${group}`)}
                </div>
                {candidates.map((candidate, index) => render_candidate(candidate, start + index))}
                {(file_status === "loading" || file_status === "error") && (
                  <p className="agent-mention-menu__empty">
                    {t(`agent_page.mention.files.${file_status}`)}
                  </p>
                )}
              </div>
            );
          })}
          {matching_candidates.length === 0 &&
            file_query.status !== "loading" &&
            file_query.status !== "error" && (
              <p className="agent-mention-menu__empty">{t("agent_page.mention.no_matches")}</p>
            )}
        </div>
      )}
      <div className="agent-composer__editor" inert={disabled || undefined}>
        <div ref={host_ref} className="agent-composer__input" />
      </div>
      <AgentReferenceFloatingTooltip
        hovered={reference_menu !== null || annotation !== null ? null : hovered_reference}
        skills={props.skills}
      />
      <AppDropdownMenu
        open={reference_menu !== null}
        onOpenChange={(open) => {
          if (!open) set_reference_menu(null);
        }}
      >
        <AppDropdownMenuTrigger
          render={<span />}
          nativeButton={false}
          aria-hidden
          tabIndex={-1}
          className="agent-composer__reference-menu-anchor"
          style={{ left: reference_menu?.x, top: reference_menu?.y }}
        />
        {menu !== null ? (
          <AppDropdownMenuContent
            align="start"
            matchTriggerWidth={false}
            finalFocus={() => view_ref.current?.contentDOM}
          >
            {menu.items.map(({ label, run }) => (
              <AppDropdownMenuItem key={label} onClick={run}>
                {t(label)}
              </AppDropdownMenuItem>
            ))}
            {!editor_read_only && reference_menu !== null && (
              <>
                <AppDropdownMenuSeparator />
                <AppDropdownMenuItem
                  variant="destructive"
                  onClick={() => change_reference(reference_menu.node, "")}
                >
                  {t("app.action.delete")}
                </AppDropdownMenuItem>
              </>
            )}
          </AppDropdownMenuContent>
        ) : null}
      </AppDropdownMenu>
      {annotation !== null && (
        <AgentReferenceAnnotationPopover
          anchor={annotation.node}
          annotation={annotation.reference}
          on_close={() => set_annotation(null)}
          final_focus={() => view_ref.current?.contentDOM ?? null}
          on_save={
            editor_read_only
              ? undefined
              : (comment) => {
                  change_reference(
                    annotation.node,
                    format_agent_reference({ ...annotation.reference, comment }),
                  );
                  set_annotation(null);
                }
          }
        />
      )}
      <input
        ref={file_input_ref}
        className="agent-composer__file-input"
        type="file"
        multiple
        tabIndex={-1}
        onChange={(event) => {
          handle_files(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <div className="agent-composer__footer">
        <div className="agent-composer__footer-actions">{actions.actions}</div>
        <div className="agent-composer__footer-end">{actions.submit}</div>
      </div>
    </form>
  );

  /** 所有分组共用连续 option 索引，使键盘导航与 aria-activedescendant 指向同一项。 */
  function render_candidate(candidate: AgentMentionCandidate, index: number): JSX.Element {
    const InstructionIcon = candidate.kind === "instruction" ? candidate.icon : null;
    const disabled = candidate.kind === "instruction" && candidate.disabled;
    const image_path =
      candidate.kind === "image" ||
      (candidate.kind === "upload" && resolve_workspace_image_mime(candidate.title) !== null)
        ? encode_agent_workspace_path(candidate.title)
        : null;
    return (
      <Tooltip key={candidate.key} disableHoverablePopup={image_path !== null}>
        <TooltipTrigger
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={() => {
            if (!disabled) set_menu_index_override(index);
          }}
          render={
            // 整行外壳同时承接禁用项悬停与定位，避免箭头贴入文本区域。
            <TooltipTarget className="agent-mention-menu__row">
              <button
                id={`agent-mention-option-${index.toString()}`}
                type="button"
                role="option"
                aria-selected={index === menu_index}
                disabled={disabled}
                data-kind={candidate.kind}
                tabIndex={-1}
                onClick={() => select_candidate(candidate)}
              >
                {candidate.kind === "instruction" && InstructionIcon !== null ? (
                  <InstructionIcon aria-hidden="true" />
                ) : (
                  candidate.kind !== "instruction" && (
                    <Icon iconNode={agent_reference_icons[candidate.kind]} aria-hidden="true" />
                  )
                )}
                <strong>{candidate.title}</strong>
                <small>{candidate.description}</small>
              </button>
            </TooltipTarget>
          }
        />
        {image_path !== null ? (
          <AgentImageTooltipContent
            path={image_path}
            caption={candidate.title}
            description={candidate.description}
          />
        ) : (
          <TooltipContent>
            <div className="agent-mention-menu__tooltip">
              <strong>{candidate.title}</strong>
              {candidate.description !== "" && <p>{candidate.description}</p>}
            </div>
          </TooltipContent>
        )}
      </Tooltip>
    );
  }

  /** 在光标处代写 @ 打开菜单，已打开时再次点击收起；正则要求 @ 前为空白，必要时补一个空格。 */
  function toggle_instruction_menu(): void {
    const view = view_ref.current;
    if (view === null) return;
    if (menu_open) {
      set_menu_suppressed(true);
      return;
    }
    const head = view.state.selection.main.head;
    const text = /^\s?$/u.test(view.state.sliceDoc(Math.max(0, head - 1), head)) ? "@" : " @";
    instruction_trigger_ref.current = { from: head, at: head + text.length - 1, text };
    view.dispatch({
      changes: { from: head, insert: text },
      selection: EditorSelection.cursor(head + text.length),
      annotations: Transaction.addToHistory.of(false),
    });
    view.focus();
  }

  /** 菜单有候选时循环选择。零结果时把方向键交还 CodeMirror。 */
  function navigate_mention_menu(delta: 1 | -1): boolean {
    if (!menu_open || matching_candidates.length === 0) return false;
    const next_index =
      (menu_index + delta + matching_candidates.length) % matching_candidates.length;
    set_menu_index_override(next_index);
    // 键盘活动项需要显式滚入视野。鼠标接管活动项时保持菜单位置。
    scroll_mention_candidate_into_view(next_index);
    return true;
  }

  /** 历史导航从视觉首行进入。越过最新消息时恢复原始草稿。 */
  function navigate_input_history(view: EditorView, direction: "older" | "newer"): boolean {
    if (view.composing || view.state.readOnly) return false;
    const navigation = input_history_navigation_ref.current;

    if (navigation === null) {
      const input_history = props.input_state.read_history();
      if (direction === "newer" || input_history.length === 0 || !can_start_input_history(view)) {
        return false;
      }
      const next_index = input_history.length - 1;
      input_history_navigation_ref.current = {
        texts: input_history,
        index: next_index,
        original_text: props.input_state.draft.read().text,
      };
      write_agent_message_text(
        view,
        input_history[next_index]!,
        input_history_navigation_annotations,
      );
      return true;
    }

    const next_index = navigation.index + (direction === "older" ? -1 : 1);
    if (next_index < 0) return true;
    if (next_index >= navigation.texts.length) {
      input_history_navigation_ref.current = null;
      write_agent_message_text(
        view,
        navigation.original_text,
        input_history_navigation_annotations,
      );
      return true;
    }
    navigation.index = next_index;
    write_agent_message_text(
      view,
      navigation.texts[next_index]!,
      input_history_navigation_annotations,
    );
    return true;
  }
}

const COMPOSER_HIGHLIGHT_POSITION = "--agent-composer-highlight-position";
const COMPOSER_HIGHLIGHT_DISABLED = "(prefers-reduced-motion: reduce), (forced-colors: active)";

/** 高光属于表单，由 CSS 读取位置，指针移动无需重渲染编辑器。 */
function useAgentComposerHighlight(
  form_ref: RefObject<HTMLFormElement | null>,
  enabled: boolean,
): void {
  useEffect(() => {
    const form = form_ref.current;
    if (!enabled || form === null) return;

    const preference = window.matchMedia(COMPOSER_HIGHLIGHT_DISABLED);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let frame: number | null = null; // 同一帧只读取一次表单位置，使用最近的指针坐标。
    let client_x = 0;
    let client_y = 0;

    const clear = (): void => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      form.style.removeProperty(COMPOSER_HIGHLIGHT_POSITION);
    };

    const update = (): void => {
      frame = null;
      const { left, top, right, bottom } = form.getBoundingClientRect();
      // 候选菜单仍是表单子节点，但可以显示在边框之外。
      if (client_x < left || client_x >= right || client_y < top || client_y >= bottom) {
        clear();
        return;
      }
      form.style.setProperty(
        COMPOSER_HIGHLIGHT_POSITION,
        `${client_x - left}px ${client_y - top}px`,
      );
    };

    const move = (event: PointerEvent): void => {
      if (event.pointerType !== "mouse" || preference.matches) return;
      client_x = event.clientX;
      client_y = event.clientY;
      frame ??= window.requestAnimationFrame(update);
    };

    form.addEventListener("pointermove", move, { ...options, passive: true });
    form.addEventListener("pointerleave", clear, options);
    form.addEventListener("pointercancel", clear, options);
    preference.addEventListener("change", clear, options);
    return () => {
      listeners.abort();
      clear();
    };
  }, [enabled, form_ref]);
}

/** 视觉顶部由 CodeMirror 判断，原生覆盖软换行。 */
function can_start_input_history(view: EditorView): boolean {
  const selection = view.state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;
  return view.moveToLineBoundary(selection.main, false, true).head === 0;
}

/** 用单次事务同步正文，并将光标放在末尾。 */
function write_agent_message_text(
  view: EditorView,
  text: string,
  annotations: NonNullable<TransactionSpec["annotations"]>,
): void {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: EditorSelection.cursor(text.length),
    annotations,
  });
}

/** 只读取当前行光标前的查询，允许路径包含空格。 */
function find_mention_query(state: EditorState): MentionQuery | null {
  const selection = state.selection.main;
  if (!selection.empty) return null;
  const line = state.doc.lineAt(selection.head);
  const before = state.doc.sliceString(line.from, selection.head);
  const match = before.match(/(^|\s)@([^@]*)$/u);
  if (match === null) return null;
  const from = selection.head - match[0].length + match[1]!.length;
  const token = state.field(mention_tokens_field).iter(from);
  if (token.value !== null && token.from < selection.head && token.to > from) return null;
  return { from, to: selection.head, text: match[2] ?? "" };
}

/** 上传只在当前光标插入，保持用户焦点和选中的文字。 */
function insert_reference_text(view: EditorView, marker: string, focus = true): void {
  const selection = view.state.selection.main;
  const { from, to } = focus ? selection : { from: selection.head, to: selection.head };
  const before = from > 0 && !/\s/u.test(view.state.sliceDoc(from - 1, from)) ? " " : "";
  const after = /\s/u.test(view.state.sliceDoc(to, to + 1)) ? "" : " ";
  const insert = before + marker + after;
  view.dispatch({
    changes: { from, to, insert },
    selection: focus || selection.empty ? EditorSelection.cursor(from + insert.length) : undefined,
    annotations: isolateHistory.of("full"),
    scrollIntoView: focus,
  });
  if (focus) view.focus();
}
