import {
  type JSX,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from "react";
import { TriangleAlert, WrapText } from "lucide-react";

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Transaction,
  type Extension,
} from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as editorPlaceholder,
} from "@codemirror/view";

import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { useI18n } from "@frontend/app/locale/locale-context";
import { cn } from "@frontend/widgets/classnames";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import {
  app_editor_text_mark_field,
  app_editor_whitespace_extension,
  create_app_editor_text_mark_hover_extension,
  create_app_viewer_ranges,
  type AppEditorSyntax,
  type AppViewerRange,
  type AppTextMark,
  normalize_app_text_marks,
  resolve_app_editor_readonly_extensions,
  resolve_app_editor_syntax_extensions,
  resolve_app_editor_theme_extensions,
  set_app_editor_text_marks_effect,
} from "@frontend/widgets/app-editor/app-editor-code-mirror";

type AppEditorVariant = "document" | "field" | "viewer";

/** 消费方通过编辑器自身定位输入焦点，CodeMirror 实例由控件持有。 */
export type AppEditorHandle = { focus: () => void };

type AppEditorBaseProps = {
  ref?: Ref<AppEditorHandle>;
  value: string;
  aria_label: string;
  placeholder?: string;
  class_name?: string;
};

type AppEditorEditingProps = {
  read_only: boolean;
  error_message?: string | null;
  error_action?: ReactNode;
  aria_invalid?: boolean;
  indent_with_tab?: boolean;
  marks?: readonly AppTextMark[];
  on_change?: (next_value: string) => void;
  on_blur?: (() => void) | undefined;
};

type AppEditorDocumentProps = AppEditorBaseProps &
  AppEditorEditingProps & {
    variant?: "document";
    syntax?: AppEditorSyntax;
    extensions?: Extension | undefined; // 随编辑器挂载安装，调用方通过组件身份切换业务文档。
  };

type AppEditorFieldProps = AppEditorBaseProps &
  AppEditorEditingProps & {
    variant: "field";
    syntax?: never;
  };

type AppEditorViewerProps = AppEditorBaseProps & {
  variant: "viewer";
  syntax?: AppEditorSyntax;
  ranges?: readonly AppViewerRange[] | undefined;
  active?: boolean; // 隐藏视图延迟恢复位置，并暂停发布滚动记录。
  initial_scroll_top?: number; // 首次可见时消费，后续滚动由编辑器实例持有。
  on_scroll?: (top: number) => void;
};

type AppEditorProps = AppEditorDocumentProps | AppEditorFieldProps | AppEditorViewerProps;

type NormalizedAppEditorProps = AppEditorBaseProps &
  AppEditorEditingProps & {
    variant: AppEditorVariant;
    syntax: AppEditorSyntax;
    aria_invalid: boolean;
    indent_with_tab: boolean;
    marks: readonly AppTextMark[];
  };

// 各维度独立重配，避免 React 属性变化时重建 EditorView 和丢失选区。
const editor_theme_compartment = new Compartment();
const editor_readonly_compartment = new Compartment();
const editor_syntax_compartment = new Compartment();
const editor_variant_compartment = new Compartment();
const editor_keymap_compartment = new Compartment();
const editor_placeholder_compartment = new Compartment();
const editor_viewer_ranges_compartment = new Compartment();
const empty_app_text_marks: readonly AppTextMark[] = Object.freeze([]);
const empty_viewer_ranges: readonly AppViewerRange[] = Object.freeze([]);

/** 把互斥的公开形态收口为 CodeMirror 唯一运行配置。 */
function normalize_app_editor_props(props: AppEditorProps): NormalizedAppEditorProps {
  if (props.variant === "viewer") {
    return {
      ...props,
      syntax: props.syntax ?? "plain",
      read_only: true,
      aria_invalid: false,
      indent_with_tab: false,
      marks: empty_app_text_marks,
    };
  }

  return {
    ...props,
    variant: props.variant ?? "document",
    syntax: props.variant === "field" ? "plain" : (props.syntax ?? "plain"),
    aria_invalid: Boolean(props.error_message) || props.aria_invalid === true,
    indent_with_tab: props.indent_with_tab ?? true,
    marks: props.marks ?? empty_app_text_marks,
  };
}

/** 字段形态不允许换行，外部多行值统一折叠为空格。 */
function normalize_field_editor_value(value: string): string {
  return value.replace(/\r\n|\r|\n/gu, " ");
}

/** 字段形态在事务边界强制单行，并吞掉 Enter 以避免表单误提交。 */
const field_editor_single_line_extension: Extension = [
  EditorState.transactionFilter.of((transaction) => {
    if (!transaction.docChanged || transaction.newDoc.lines <= 1) {
      return transaction;
    }

    const next_value = normalize_field_editor_value(transaction.newDoc.toString());
    const next_head = normalize_field_editor_value(
      transaction.newDoc.sliceString(0, transaction.newSelection.main.head),
    ).length;

    return {
      changes: {
        from: 0,
        to: transaction.startState.doc.length,
        insert: next_value,
      },
      selection: EditorSelection.cursor(next_head),
    };
  }),
  Prec.high(
    keymap.of([
      {
        key: "Enter",
        run: () => true,
      },
      {
        key: "Shift-Enter",
        run: () => true,
      },
    ]),
  ),
];

/** 多行形态共享行号、空白标记与可切换换行，字段形态只保留单行约束。 */
function resolve_app_editor_variant_extensions(
  variant: AppEditorVariant,
  wrap_lines: boolean,
): Extension[] {
  if (variant === "field") {
    return [field_editor_single_line_extension];
  }

  return [
    lineNumbers(),
    app_editor_whitespace_extension,
    ...(variant === "document" ? [highlightActiveLineGutter()] : []),
    ...(wrap_lines ? [EditorView.lineWrapping] : []),
  ];
}

/** 占位文案作为可重配扩展跟随当前语言与页面语义。 */
function resolve_app_editor_placeholder_extension(placeholder: string | undefined): Extension {
  return placeholder === undefined || placeholder === "" ? [] : editorPlaceholder(placeholder);
}

/** 外部值进入字段形态前先应用与事务一致的单行规则。 */
function resolve_app_editor_value(value: string, variant: AppEditorVariant): string {
  if (variant === "field") {
    return normalize_field_editor_value(value);
  }

  return value;
}

/** Tab 是否缩进由调用方决定，其余键位始终沿用 CodeMirror 默认映射。 */
function resolve_app_editor_keymap_extension(indent_with_tab: boolean): Extension {
  return keymap.of([
    ...(indent_with_tab ? [indentWithTab] : []),
    ...defaultKeymap,
    ...historyKeymap,
  ]);
}

/** 保留多选区结构，只裁剪越过新文档末尾的端点。 */
function create_clamped_selection(
  selection: EditorSelection,
  next_length: number,
): EditorSelection {
  return EditorSelection.create(
    selection.ranges.map((range) => {
      return EditorSelection.range(
        Math.min(range.anchor, next_length),
        Math.min(range.head, next_length),
      );
    }),
    selection.mainIndex,
  );
}

/** 创建基础扩展，并通过 `Compartment` 更新运行配置。 */
function create_editor_extensions(args: {
  theme_extension: Extension;
  variant_extension: Extension;
  keymap_extension: Extension;
  placeholder_extension: Extension;
  read_only: boolean;
  on_change: (next_value: string) => void;
  on_blur: () => void;
  suppress_change_ref: { current: boolean };
  marks_ref: { current: readonly AppTextMark[] };
}): Extension[] {
  return [
    editor_theme_compartment.of(args.theme_extension),
    editor_readonly_compartment.of(resolve_app_editor_readonly_extensions(args.read_only)),
    editor_syntax_compartment.of([]),
    editor_variant_compartment.of(args.variant_extension),
    editor_placeholder_compartment.of(args.placeholder_extension),
    app_editor_text_mark_field,
    create_app_editor_text_mark_hover_extension(args.marks_ref),
    drawSelection(),
    history(),
    args.keymap_extension,
    EditorView.domEventHandlers({
      blur: () => {
        args.on_blur();
      },
    }),
    EditorView.updateListener.of((update) => {
      // 为什么：这是受控编辑器，外部同步 value 时不能再向上触发 on_change 形成回环
      if (!update.docChanged || args.suppress_change_ref.current) {
        return;
      }

      args.on_change(update.state.doc.toString());
    }),
  ];
}

/**
 * 受控 CodeMirror 表面，统一字段、正文与只读查看器的互斥语义。
 * 正文通过 `aria_label` 命名。调用方用普通容器组合字段，避免 `label` 将点击转发给内部换行按钮。
 */
export function AppEditor(props: AppEditorProps): JSX.Element {
  const { resolved_theme, font_size_preference } = useAppearance();
  const { t } = useI18n();
  const config = normalize_app_editor_props(props);
  const { indent_with_tab, read_only, syntax, variant } = config;
  const [wrap_lines, set_wrap_lines] = useState(true);
  const wrap_lines_enabled = variant !== "field" && wrap_lines;
  const value = resolve_app_editor_value(props.value, variant);
  const ranges =
    props.variant === "viewer" ? (props.ranges ?? empty_viewer_ranges) : empty_viewer_ranges;
  const editor_mount_ref = useRef<HTMLDivElement | null>(null);
  const editor_view_ref = useRef<EditorView | null>(null);
  const viewer_active = props.variant !== "viewer" || props.active !== false;
  const pending_scroll_top = useRef(
    props.variant === "viewer" ? props.initial_scroll_top : undefined,
  );
  const viewer_on_scroll =
    props.variant === "viewer" && viewer_active ? props.on_scroll : undefined;
  const on_scroll_ref = useRef<AppEditorViewerProps["on_scroll"]>(viewer_on_scroll);
  useLayoutEffect(() => {
    on_scroll_ref.current = viewer_on_scroll;
  }, [viewer_on_scroll]);
  useImperativeHandle(props.ref, () => ({ focus: () => editor_view_ref.current?.focus() }), []);
  // CSS 字号变化后刷新行盒与光标测量，沿用当前文档和选区。
  useEffect(() => {
    editor_view_ref.current?.requestMeasure();
  }, [font_size_preference]);
  const on_change_ref = useRef(config.on_change);
  const on_blur_ref = useRef(config.on_blur);
  const suppress_change_ref = useRef(false);
  // `EditorView` 独立于 React 重渲染，运行配置通过各自的 `Compartment` 同步。
  const initial_value_ref = useRef(value);
  const initial_ranges_ref = useRef(ranges);
  const initial_extensions_ref = useRef<Extension>(
    props.variant === "field" || props.variant === "viewer" ? [] : (props.extensions ?? []),
  );
  const applied_document_ref = useRef({ value, ranges, variant });
  const initial_aria_label_ref = useRef(props.aria_label);
  const initial_aria_invalid_ref = useRef(config.aria_invalid);
  const initial_read_only_ref = useRef(read_only);
  const initial_variant_ref = useRef(variant);
  const initial_indent_with_tab_ref = useRef(indent_with_tab);
  const initial_placeholder_ref = useRef(props.placeholder);
  const initial_marks = normalize_app_text_marks(value.length, config.marks);
  const initial_marks_ref = useRef(initial_marks);
  const marks_ref = useRef<readonly AppTextMark[]>(initial_marks);
  const initial_theme_extension_ref = useRef(
    resolve_app_editor_theme_extensions(resolved_theme, syntax),
  );

  useEffect(() => {
    on_change_ref.current = config.on_change;
  }, [config.on_change]);

  useEffect(() => {
    on_blur_ref.current = config.on_blur;
  }, [config.on_blur]);

  useEffect(() => {
    if (editor_mount_ref.current === null) {
      return;
    }

    const editor_state = EditorState.create({
      doc: initial_value_ref.current,
      extensions: [
        initial_extensions_ref.current,
        EditorView.domEventHandlers({
          scroll(_event, view) {
            on_scroll_ref.current?.(view.scrollDOM.scrollTop);
          },
        }),
        editor_viewer_ranges_compartment.of(create_app_viewer_ranges(initial_ranges_ref.current)),
        ...create_editor_extensions({
          theme_extension: initial_theme_extension_ref.current,
          variant_extension: resolve_app_editor_variant_extensions(
            initial_variant_ref.current,
            true,
          ),
          keymap_extension: editor_keymap_compartment.of(
            resolve_app_editor_keymap_extension(initial_indent_with_tab_ref.current),
          ),
          placeholder_extension: resolve_app_editor_placeholder_extension(
            initial_placeholder_ref.current,
          ),
          read_only: initial_read_only_ref.current,
          on_change: (next_value) => {
            on_change_ref.current?.(next_value);
          },
          on_blur: () => {
            on_blur_ref.current?.();
          },
          suppress_change_ref,
          marks_ref,
        }),
      ],
    });

    const editor_view = new EditorView({
      state: editor_state,
      parent: editor_mount_ref.current,
    });

    editor_view.contentDOM.setAttribute("aria-label", initial_aria_label_ref.current);
    editor_view.contentDOM.setAttribute(
      "aria-invalid",
      initial_aria_invalid_ref.current ? "true" : "false",
    );
    editor_view.contentDOM.setAttribute("spellcheck", "false");
    editor_view.dispatch({
      effects: set_app_editor_text_marks_effect.of(initial_marks_ref.current),
    });
    editor_view_ref.current = editor_view;

    return () => {
      // StrictMode 重建实例时也恢复已消费的初始位置，隐藏标签保留尚未应用的位置。
      pending_scroll_top.current ??= editor_view.scrollDOM.scrollTop;
      editor_view.destroy();
      editor_view_ref.current = null;
    };
  }, []);

  // 后台标签挂载时没有布局，首次显示时才消费初始位置。
  useEffect(() => {
    const view = editor_view_ref.current;
    if (!view || !viewer_active) return;
    view.requestMeasure();
    if (pending_scroll_top.current !== undefined) {
      view.scrollDOM.scrollTop = pending_scroll_top.current;
      pending_scroll_top.current = undefined;
    }
  }, [viewer_active]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    editor_view.contentDOM.setAttribute("aria-label", props.aria_label);
    editor_view.contentDOM.setAttribute("aria-invalid", config.aria_invalid ? "true" : "false");
  }, [config.aria_invalid, props.aria_label]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    editor_view.dispatch({
      effects: editor_theme_compartment.reconfigure(
        resolve_app_editor_theme_extensions(resolved_theme, syntax),
      ),
    });
  }, [resolved_theme, syntax]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    let active = true; // 切换语法或卸载后，迟到的语言模块不能配置旧视图。
    editor_view.dispatch({ effects: editor_syntax_compartment.reconfigure([]) });
    if (syntax !== "plain")
      void resolve_app_editor_syntax_extensions(syntax).then((extension) => {
        if (active)
          editor_view.dispatch({ effects: editor_syntax_compartment.reconfigure(extension) });
      });
    return () => {
      active = false;
    };
  }, [syntax]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    editor_view.dispatch({
      effects: editor_variant_compartment.reconfigure(
        resolve_app_editor_variant_extensions(variant, wrap_lines_enabled),
      ),
    });
  }, [variant, wrap_lines_enabled]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    editor_view.dispatch({
      effects: editor_keymap_compartment.reconfigure(
        resolve_app_editor_keymap_extension(indent_with_tab),
      ),
    });
  }, [indent_with_tab]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    editor_view.dispatch({
      effects: editor_placeholder_compartment.reconfigure(
        resolve_app_editor_placeholder_extension(props.placeholder),
      ),
    });
  }, [props.placeholder]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    editor_view.dispatch({
      effects: editor_readonly_compartment.reconfigure(
        resolve_app_editor_readonly_extensions(read_only),
      ),
    });
  }, [read_only]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    const previous = applied_document_ref.current;
    // 可编辑文档读取当前输入。只读查看器复用上次外部值，省去全文拼接。
    const current_value =
      variant === "viewer" && previous.variant === "viewer"
        ? previous.value
        : editor_view.state.doc.toString();
    // CodeMirror 把 CRLF 等换行折算为单个换行，比较、插入与选区裁剪都以转换后的文档为准。
    const next_doc =
      current_value === value ? editor_view.state.doc : editor_view.state.toText(value);
    const doc_changed = !next_doc.eq(editor_view.state.doc);
    if (!doc_changed && previous.ranges === ranges) {
      applied_document_ref.current = { value, ranges, variant };
      return;
    }

    const next_selection = create_clamped_selection(editor_view.state.selection, next_doc.length);

    suppress_change_ref.current = true;
    try {
      editor_view.dispatch({
        ...(doc_changed
          ? { changes: { from: 0, to: editor_view.state.doc.length, insert: next_doc } }
          : {}),
        effects: editor_viewer_ranges_compartment.reconfigure(create_app_viewer_ranges(ranges)),
        selection: next_selection,
        // 外部载入可以替换固定结构，替换过程不进入用户撤销历史。
        filter: false,
        annotations: Transaction.addToHistory.of(false),
      });
      applied_document_ref.current = { value, ranges, variant };
    } finally {
      suppress_change_ref.current = false;
    }
  }, [ranges, value, variant]);

  useEffect(() => {
    const editor_view = editor_view_ref.current;
    if (editor_view === null) {
      return;
    }

    const next_marks = normalize_app_text_marks(value.length, config.marks);
    marks_ref.current = next_marks;
    editor_view.dispatch({
      effects: set_app_editor_text_marks_effect.of(next_marks),
    });
  }, [config.marks, value]);

  return (
    <div
      data-invalid={config.error_message ? "true" : undefined}
      data-readonly={read_only ? "true" : undefined}
      className={cn(
        "app-editor",
        variant === "field" ? "app-editor--field" : undefined,
        variant === "viewer" ? "app-editor--viewer" : undefined,
        wrap_lines_enabled ? "app-editor--wrap-lines" : undefined,
        read_only && variant !== "viewer" ? "app-editor--readonly" : undefined,
        config.error_message ? "app-editor--invalid" : undefined,
        props.class_name,
      )}
    >
      <div className="app-editor__viewport">
        {variant === "field" ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <AppButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="app-editor__wrap-action"
                  aria-label={t("app.editor.line_wrap")}
                  aria-pressed={wrap_lines}
                  onPointerDown={(event) => {
                    // 指针切换只改变视图偏好，保持正文焦点并避免触发失焦提交。
                    event.preventDefault();
                  }}
                  onClick={() => set_wrap_lines((current_value) => !current_value)}
                >
                  <WrapText aria-hidden="true" />
                </AppButton>
              }
            />
            <TooltipContent side="left">
              <p>
                {t("app.tooltip.value", {
                  TITLE: t("app.editor.line_wrap"),
                  VALUE: t(wrap_lines ? "app.state.enabled" : "app.state.disabled"),
                })}
              </p>
            </TooltipContent>
          </Tooltip>
        )}
        <div ref={editor_mount_ref} className="app-editor__mount" />
      </div>
      {config.error_message && (
        <div className="app-editor__error" role="alert">
          <TriangleAlert aria-hidden="true" />
          <span>{config.error_message}</span>
          {config.error_action}
        </div>
      )}
    </div>
  );
}
