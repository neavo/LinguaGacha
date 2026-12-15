import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { PencilLine } from "lucide-react";
import {
  type JSX,
  memo,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import type { ProofreadingDialogState } from "@frontend/pages/proofreading-page/proofreading-page-ui-types";
import { AppButton } from "@frontend/widgets/app-button";
import { Badge } from "@frontend/widgets/badge/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import type { ReadProofreadingContext } from "../proofreading-page-state-contract";
import type {
  ProofreadingContextItem,
  ProofreadingContextPage,
} from "@shared/proofreading/proofreading-types";

const CONTEXT_PRELOAD_THRESHOLD_PX = 240; // 距边缘留出一屏左右的预加载缓冲，减少触顶/触底停顿

type ContextLoadDirection = "before" | "after";

// 每侧独立推进游标，空游标表示已到文件边界。
type ContextEdge = {
  cursor: string | undefined;
  status: "idle" | "loading" | "paused";
};

type ProofreadingContextViewProps = {
  initial_page: ProofreadingContextPage;
  target_row_id: string;
  draft_item: ProofreadingDialogState["draft_item"];
  disabled: boolean;
  on_load_more: ReadProofreadingContext;
  on_open_item: (row_id: string) => Promise<void>;
};

type ProofreadingContextRowProps = {
  item: ProofreadingContextItem;
  draft: ProofreadingContextViewProps["draft_item"] | undefined;
  disabled: boolean;
  tooltip_handle: TooltipPrimitive.Handle<unknown>;
  on_open_item: (row_id: string) => Promise<void>;
};

/** 保留原字符以支持复制，同时为三类空白叠加可见标记。 */
function render_visible_whitespace(text: string): ReactNode[] {
  return text.split(/([ \t\u3000])/u).map((segment, index) => {
    let kind: "space" | "tab" | "fullwidth-space";
    if (segment !== " " && segment !== "\t" && segment !== "　") {
      return segment;
    }
    if (segment === " ") {
      kind = "space";
    } else if (segment === "\t") {
      kind = "tab";
    } else {
      kind = "fullwidth-space";
    }
    return (
      <span
        key={index}
        className={`proofreading-page__context-whitespace proofreading-page__context-whitespace--${kind}`}
      >
        {segment}
      </span>
    );
  });
}

/** 把可选姓名与正文组合为上下文双栏共用的字段内容。 */
function render_context_text(
  name: string | null,
  text: string,
  tooltip_handle: TooltipPrimitive.Handle<unknown>,
): JSX.Element {
  return (
    <dd className="proofreading-page__context-text">
      {name === null ? null : (
        <TooltipTrigger
          handle={tooltip_handle}
          payload={name}
          render={
            <Badge className="proofreading-page__context-name">
              <span className="proofreading-page__context-name-label">{name}</span>
            </Badge>
          }
        />
      )}
      <span>{render_visible_whitespace(text)}</span>
    </dd>
  );
}

/** 单条上下文保持只读快照语义，续载新批次时已渲染行无需重渲染。 */
const ProofreadingContextRow = memo(function ProofreadingContextRow(
  props: ProofreadingContextRowProps,
): JSX.Element {
  const { t } = useI18n();
  const edit_label = t("proofreading_page.action.edit_item");
  const translation = props.draft ?? props.item;
  return (
    <li className="proofreading-page__context-item" aria-current={props.draft ? "true" : undefined}>
      <div className="proofreading-page__context-item-meta">
        <TooltipTrigger
          handle={props.tooltip_handle}
          payload={edit_label}
          render={
            <AppButton
              variant="ghost"
              size="icon-xs"
              disabled={props.disabled}
              aria-label={edit_label}
              onClick={() => {
                void props.on_open_item(props.item.row_id);
              }}
            >
              <PencilLine aria-hidden="true" />
            </AppButton>
          }
        />
        <span className="proofreading-page__context-row-number">#{props.item.row_number}</span>
      </div>
      <dl className="proofreading-page__context-pair">
        <div className="proofreading-page__context-field">
          <dt>{t("proofreading_page.fields.source")}</dt>
          {render_context_text(props.item.name_src || null, props.item.src, props.tooltip_handle)}
        </div>
        <div className="proofreading-page__context-field proofreading-page__context-field--translation">
          <dt>{t("proofreading_page.fields.translation")}</dt>
          {render_context_text(translation.name_dst || null, translation.dst, props.tooltip_handle)}
        </div>
      </dl>
    </li>
  );
});

/** 展示同内部文件上下文并支持双向滚动续载，目标导航交给页面处理。 */
export function ProofreadingContextView(props: ProofreadingContextViewProps): JSX.Element {
  const { t } = useI18n();
  const { on_load_more } = props;

  const [items, set_items] = useState<ProofreadingContextItem[]>(() => props.initial_page.rows);
  const [tooltip_handle] = useState(() => TooltipPrimitive.createHandle()); // 所有姓名与编辑按钮共用一个提示浮层。
  const items_ref = useRef<HTMLOListElement>(null);
  const first_ref = useRef<{ row: HTMLElement; top: number } | null>(null);
  const edges = useRef<Record<ContextLoadDirection, ContextEdge>>({
    before: {
      cursor: props.initial_page.has_before ? items[0]?.row_id : undefined,
      status: "idle",
    },
    after: {
      cursor: props.initial_page.has_after ? items.at(-1)?.row_id : undefined,
      status: "idle",
    },
  });

  /** 同一侧只允许一个请求在途。失败后滚离该侧才允许重试，避免连续弹出通知。 */
  const load_edge = useCallback(
    async (direction: ContextLoadDirection, distance: number): Promise<void> => {
      const edge = edges.current[direction];
      if (distance > CONTEXT_PRELOAD_THRESHOLD_PX) {
        if (edge.status === "paused") edge.status = "idle";
        return;
      }
      if (edge.status !== "idle" || edge.cursor === undefined) return;

      edge.status = "loading";
      try {
        const page = await on_load_more({ row_id: edge.cursor, direction });
        if (!items_ref.current) return; // 离开上下文后丢弃迟到的结果。
        const before = direction === "before";
        const more = before ? page.has_before : page.has_after;
        edge.cursor = more ? page.rows.at(before ? 0 : -1)?.row_id : undefined;
        edge.status = "idle";
        if (page.rows.length) {
          set_items((previous) =>
            before ? [...page.rows, ...previous] : [...previous, ...page.rows],
          );
        }
      } catch (error) {
        if (!items_ref.current) return;
        edge.status = "paused";
        push_error_toast(t("app.feedback.read_failed"), error);
      }
    },
    [on_load_more, t],
  );

  /** 视口未展开时跳过检测，两端可同时进入预加载范围。 */
  const check_edges = useCallback(
    (list: HTMLOListElement): void => {
      if (list.clientHeight <= 0) return;
      void load_edge("before", list.scrollTop);
      void load_edge("after", list.scrollHeight - list.scrollTop - list.clientHeight);
    },
    [load_edge],
  );

  // 首屏居中。续载时只补偿原首行的位移，避免把同时追加的尾行算入顶部高度。
  useLayoutEffect(() => {
    const list = items_ref.current;
    const first = list?.firstElementChild;
    if (!list || !(first instanceof HTMLElement)) return;
    const previous = first_ref.current;
    if (!previous) {
      const current = list.querySelector<HTMLElement>("[aria-current='true']");
      if (current) {
        list.scrollTop = current.offsetTop + (current.offsetHeight - list.clientHeight) / 2;
      }
    } else if (previous.row !== first) {
      list.scrollTop += previous.row.offsetTop - previous.top;
    }
    first_ref.current = { row: first, top: first.offsetTop };
    // 短列表可能无法产生滚动事件，主动补齐视口。
    if (
      list.clientHeight > 0 &&
      list.scrollHeight <= list.clientHeight + CONTEXT_PRELOAD_THRESHOLD_PX
    ) {
      check_edges(list);
    }
  }, [items, check_edges]);

  return (
    <section
      className="proofreading-page__context-view"
      aria-label={t("proofreading_page.action.view_context")}
    >
      <ol
        ref={items_ref}
        className="proofreading-page__context-items"
        onScroll={(event) => check_edges(event.currentTarget)}
      >
        {items.map((item) => (
          <ProofreadingContextRow
            key={item.row_id}
            item={item}
            draft={item.row_id === props.target_row_id ? props.draft_item : undefined}
            disabled={props.disabled}
            tooltip_handle={tooltip_handle}
            on_open_item={props.on_open_item}
          />
        ))}
      </ol>
      <Tooltip handle={tooltip_handle}>
        {({ payload }) =>
          typeof payload !== "string" ? null : <TooltipContent>{payload}</TooltipContent>
        }
      </Tooltip>
    </section>
  );
}
