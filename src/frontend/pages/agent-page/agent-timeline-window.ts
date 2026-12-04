import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

const VISIBLE_ENTRY_BUDGET = 80; // 同时限制初始窗口和每次边界展开的工作量。
const MIN_VISIBLE_ROUNDS = 6; // 条目很少时仍保留足够的连续上下文。
const EDGE_EXPAND_THRESHOLD_PX = 240; // 接近窗口两端前预先展开，避免用户撞到边界。
const AGENT_ROUND_JUMP_TOP_OFFSET_PX = 24; // 与消息流顶部内边距保持一致。

type ScrollAnchor = Readonly<{ height: number; top: number }>;
type RoundWindow = Readonly<{ start_id: string; end_id: string | null }>;
type PendingRestore = Readonly<{ anchor_round_id: string; offset_px: number }>;

export type AgentConversationReadingPosition =
  | Readonly<{ follow_latest: true }>
  | Readonly<{
      follow_latest: false;
      anchor_round_id: string;
      offset_px: number;
    }>;

export type AgentConversationReadingState = AgentConversationReadingPosition &
  Readonly<{ chat_id: string }>;

type AgentTimelineWindowOptions = Readonly<{
  active: boolean;
  initial_reading?: AgentConversationReadingPosition | null;
  round_ids: readonly string[];
  round_entry_counts: readonly number[];
  conversation_ref: RefObject<HTMLElement | null>;
  activate_follow: (target: HTMLElement | null) => void;
  deactivate_follow: () => void;
  sync_scroll_top: (target: HTMLElement) => void;
  on_reading_change?: (reading: AgentConversationReadingPosition) => void;
}>;

/**
 * 时间线按常量预算切片：跟随时渲染尾部，跨工程恢复或跳转时围绕目标轮次渲染，
 * 滚动接近已渲染窗口两端时自动向对应方向续载。
 */
export function useAgentTimelineWindow({
  active,
  initial_reading = null,
  round_ids,
  round_entry_counts,
  conversation_ref,
  activate_follow,
  deactivate_follow,
  sync_scroll_top,
  on_reading_change,
}: AgentTimelineWindowOptions): {
  visible_round_ids: readonly string[];
  handle_scroll: (container: HTMLElement, following_now: boolean) => void;
  jump_to_round: (round_id: string) => void;
  pin_current_position: () => void;
  reset_to_latest: () => void;
} {
  const [window, set_window] = useState<RoundWindow | null>(() => {
    if (initial_reading === null || initial_reading.follow_latest) return null;
    const target_index = round_ids.indexOf(initial_reading.anchor_round_id);
    if (target_index < 0) return null;
    return create_anchored_window(round_ids, round_entry_counts, target_index);
  });
  const pending_anchor_ref = useRef<ScrollAnchor | null>(null);
  const pending_restore_ref = useRef<PendingRestore | null>(
    initial_reading !== null && !initial_reading.follow_latest
      ? {
          anchor_round_id: initial_reading.anchor_round_id,
          offset_px: initial_reading.offset_px,
        }
      : null,
  );
  const last_scroll_top_ref = useRef<number | null>(null);

  const [start_index, end_index] = resolve_window_bounds(round_ids, round_entry_counts, window);
  const visible_round_ids = useMemo(
    () => round_ids.slice(start_index, end_index),
    [end_index, round_ids, start_index],
  );

  // 子时间线提交后，在浏览器绘制前补偿向上扩窗锚点或恢复阅读/跳转位置。
  useLayoutEffect(() => {
    const container = conversation_ref.current;
    if (!active || container === null) return;
    const anchor = pending_anchor_ref.current;
    if (anchor !== null) {
      container.scrollTop = anchor.top + (container.scrollHeight - anchor.height);
      last_scroll_top_ref.current = container.scrollTop;
      sync_scroll_top(container);
      pending_anchor_ref.current = null;
    }
    const restore = pending_restore_ref.current;
    if (restore !== null && round_ids.length > 0) {
      const target_index = round_ids.indexOf(restore.anchor_round_id);
      if (target_index < 0) {
        // 锚点轮次在后台被分叉或裁剪，自然回落到尾部跟随。
        pending_restore_ref.current = null;
        set_window(null);
        activate_follow(container);
        on_reading_change?.({ follow_latest: true });
        return;
      }
      const target = find_round_element(container, restore.anchor_round_id);
      if (target === undefined) {
        set_window(create_anchored_window(round_ids, round_entry_counts, target_index));
        return;
      }
      container.scrollTop = resolve_round_scroll_top(container, target, restore.offset_px);
      last_scroll_top_ref.current = container.scrollTop;
      sync_scroll_top(container);
      pending_restore_ref.current = null;
    }
  }, [
    active,
    activate_follow,
    conversation_ref,
    on_reading_change,
    round_entry_counts,
    round_ids,
    sync_scroll_top,
    visible_round_ids,
  ]);

  const handle_scroll = useCallback(
    (container: HTMLElement, following_now: boolean): void => {
      const previous_top = last_scroll_top_ref.current;
      const current_top = container.scrollTop;
      last_scroll_top_ref.current = current_top;

      if (following_now) {
        on_reading_change?.({ follow_latest: true });
        return;
      }

      const reading = measure_reading_anchor(container);
      if (reading !== null) on_reading_change?.(reading);

      if (pending_anchor_ref.current !== null || pending_restore_ref.current !== null) return;

      const moving_up = previous_top === null || current_top < previous_top;
      if (start_index > 0 && moving_up && current_top <= EDGE_EXPAND_THRESHOLD_PX) {
        const next_start = resolve_budget_start(round_entry_counts, start_index);
        const next_start_id = round_ids[next_start];
        if (next_start_id !== undefined) {
          pending_anchor_ref.current = { height: container.scrollHeight, top: current_top };
          set_window({ start_id: next_start_id, end_id: window?.end_id ?? null });
          return;
        }
      }

      const moving_down = previous_top === null || current_top > previous_top;
      const distance_to_bottom = container.scrollHeight - current_top - container.clientHeight;
      if (
        end_index < round_ids.length &&
        moving_down &&
        distance_to_bottom <= EDGE_EXPAND_THRESHOLD_PX
      ) {
        const next_end = resolve_budget_end(round_entry_counts, end_index);
        const current_start_id = round_ids[start_index];
        if (current_start_id !== undefined) {
          set_window({
            start_id: current_start_id,
            end_id: next_end >= round_ids.length ? null : (round_ids[next_end - 1] ?? null),
          });
          return;
        }
      }

      // 首次退出跟随时钉住当前窗口起点，尾部继续追加时不卸载正在阅读的轮次。
      if (window === null) {
        const current_start_id = round_ids[start_index];
        if (current_start_id !== undefined) {
          set_window({ start_id: current_start_id, end_id: null });
        }
      }
    },
    [end_index, on_reading_change, round_entry_counts, round_ids, start_index, window],
  );

  const jump_to_round = useCallback(
    (round_id: string): void => {
      const container = conversation_ref.current;
      if (container === null) return;
      deactivate_follow();
      const target_index = round_ids.indexOf(round_id);
      if (target_index < 0) return;

      const next_reading: AgentConversationReadingPosition = {
        follow_latest: false,
        anchor_round_id: round_id,
        offset_px: AGENT_ROUND_JUMP_TOP_OFFSET_PX,
      };
      on_reading_change?.(next_reading);

      if (target_index >= start_index && target_index < end_index) {
        const target = find_round_element(container, round_id);
        if (target !== undefined) {
          const top = resolve_round_scroll_top(container, target, AGENT_ROUND_JUMP_TOP_OFFSET_PX);
          const max_top = Math.max(0, container.scrollHeight - container.clientHeight);
          const near_expandable_edge =
            (start_index > 0 && top <= EDGE_EXPAND_THRESHOLD_PX) ||
            (end_index < round_ids.length && max_top - top <= EDGE_EXPAND_THRESHOLD_PX);
          const reduced_motion = window_reduced_motion();
          // 落点位于待展开缓冲带时直接同步到位，避免平滑滚动途经边缘触发扩窗并打断动画。
          if (near_expandable_edge || reduced_motion) {
            container.scrollTop = top;
            last_scroll_top_ref.current = container.scrollTop;
            sync_scroll_top(container);
          } else {
            container.scrollTo({ top, behavior: "smooth" });
          }
          if (window === null) {
            const current_start_id = round_ids[start_index];
            if (current_start_id !== undefined) {
              set_window({ start_id: current_start_id, end_id: null });
            }
          }
          return;
        }
      }

      pending_anchor_ref.current = null;
      pending_restore_ref.current = {
        anchor_round_id: round_id,
        offset_px: AGENT_ROUND_JUMP_TOP_OFFSET_PX,
      };
      set_window(create_anchored_window(round_ids, round_entry_counts, target_index));
    },
    [
      conversation_ref,
      deactivate_follow,
      end_index,
      on_reading_change,
      round_entry_counts,
      round_ids,
      start_index,
      sync_scroll_top,
      window,
    ],
  );

  const pin_current_position = useCallback((): void => {
    const container = conversation_ref.current;
    if (container !== null) {
      const reading = measure_reading_anchor(container);
      if (reading !== null) on_reading_change?.(reading);
    }
    if (window === null) {
      const current_start_id = round_ids[start_index];
      if (current_start_id !== undefined) {
        set_window({ start_id: current_start_id, end_id: null });
      }
    }
  }, [conversation_ref, on_reading_change, round_ids, start_index, window]);

  const reset_to_latest = useCallback((): void => {
    pending_anchor_ref.current = null;
    pending_restore_ref.current = null;
    set_window(null);
    on_reading_change?.({ follow_latest: true });
  }, [on_reading_change]);

  return {
    visible_round_ids,
    handle_scroll,
    jump_to_round,
    pin_current_position,
    reset_to_latest,
  };
}

/** 解析当前应挂载的半开区间 `[start, end)`；锚点失效时自动回退到尾部窗口。 */
function resolve_window_bounds(
  round_ids: readonly string[],
  round_entry_counts: readonly number[],
  window: RoundWindow | null,
): readonly [number, number] {
  const total = round_ids.length;
  if (total === 0) return [0, 0];
  if (window !== null) {
    const start = round_ids.indexOf(window.start_id);
    if (start >= 0) {
      if (window.end_id === null) return [start, total];
      const end_marker = round_ids.indexOf(window.end_id);
      if (end_marker >= start) return [start, end_marker + 1];
      return [start, total];
    }
  }
  return [resolve_budget_start(round_entry_counts, total), total];
}

/** 围绕目标轮次建立常量预算窗口，上方保留一轮缓冲，避免目标紧贴容器顶端。 */
function create_anchored_window(
  round_ids: readonly string[],
  round_entry_counts: readonly number[],
  target_index: number,
): RoundWindow {
  const start = Math.max(0, target_index - 1);
  const end = resolve_budget_end(round_entry_counts, start);
  return {
    start_id: round_ids[start]!,
    end_id: end >= round_ids.length ? null : (round_ids[end - 1] ?? null),
  };
}

/** 从指定尾端向前凑足条目预算与最少轮次数，两项都满足后停止。 */
function resolve_budget_start(round_entry_counts: readonly number[], end_index: number): number {
  let start = end_index;
  let entries = 0;
  let rounds = 0;
  while (start > 0 && (entries < VISIBLE_ENTRY_BUDGET || rounds < MIN_VISIBLE_ROUNDS)) {
    start--;
    entries += round_entry_counts[start] ?? 1;
    rounds++;
  }
  return start;
}

/** 从指定起点向后凑足条目预算与最少轮次数，两项都满足后停止。 */
function resolve_budget_end(round_entry_counts: readonly number[], start_index: number): number {
  let end = start_index;
  let entries = 0;
  let rounds = 0;
  while (
    end < round_entry_counts.length &&
    (entries < VISIBLE_ENTRY_BUDGET || rounds < MIN_VISIBLE_ROUNDS)
  ) {
    entries += round_entry_counts[end] ?? 1;
    end++;
    rounds++;
  }
  return end;
}

function find_round_element(container: HTMLElement, round_id: string): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>("[data-agent-round-id]")].find(
    (element) => element.dataset.agentRoundId === round_id,
  );
}

function resolve_round_scroll_top(
  container: HTMLElement,
  target: HTMLElement,
  offset_px: number,
): number {
  return Math.max(
    0,
    target.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop -
      offset_px,
  );
}

/** 记录当前视口顶部的阅读锚点轮次及其相对偏移，供跨工程重建后无漂移还原。 */
function measure_reading_anchor(container: HTMLElement): AgentConversationReadingPosition | null {
  const anchors = container.querySelectorAll<HTMLElement>("[data-agent-round-id]");
  if (anchors.length === 0) return null;
  const container_top = container.getBoundingClientRect().top;
  const reference_y = container_top + AGENT_ROUND_JUMP_TOP_OFFSET_PX;
  let matched: HTMLElement | null = null;
  for (const element of anchors) {
    if (!element.dataset.agentRoundId) continue;
    matched ??= element;
    if (element.getBoundingClientRect().top <= reference_y) {
      matched = element;
    } else {
      break;
    }
  }
  const anchor_round_id = matched?.dataset.agentRoundId;
  if (!anchor_round_id || matched === null) return null;
  return {
    follow_latest: false,
    anchor_round_id,
    offset_px: matched.getBoundingClientRect().top - container_top,
  };
}

function window_reduced_motion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
