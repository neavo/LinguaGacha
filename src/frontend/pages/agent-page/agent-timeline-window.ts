import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

const VISIBLE_ENTRY_BUDGET = 80; // 同时限制初始窗口和每次向前展开的工作量。
const MIN_VISIBLE_ROUNDS = 6; // 条目很少时仍保留足够的连续上下文。
const TOP_EXPAND_THRESHOLD_PX = 240; // 接近顶部前预先展开，避免用户撞到加载边界。
const AGENT_ROUND_JUMP_TOP_OFFSET_PX = 24; // 与消息流顶部内边距保持一致。

type ScrollAnchor = Readonly<{ height: number; top: number }>;

type AgentTimelineWindowOptions = Readonly<{
  follow_latest: boolean;
  round_ids: readonly string[];
  round_entry_counts: readonly number[];
  conversation_ref: RefObject<HTMLElement | null>;
  deactivate_follow: () => void;
}>;

/** 时间线只保留尾部常量预算；已向前展开的起点以轮次身份跨追加保持稳定。 */
export function useAgentTimelineWindow({
  follow_latest,
  round_ids,
  round_entry_counts,
  conversation_ref,
  deactivate_follow,
}: AgentTimelineWindowOptions): {
  visible_round_ids: readonly string[];
  handle_scroll: (container: HTMLElement) => void;
  jump_to_round: (round_id: string) => void;
} {
  const [window_start_round_id, set_window_start_round_id] = useState<string | null>(null);
  const pending_anchor_ref = useRef<ScrollAnchor | null>(null);
  const pending_jump_round_id_ref = useRef<string | null>(null);
  const explicit_start =
    window_start_round_id === null ? -1 : round_ids.indexOf(window_start_round_id);
  const start_index =
    explicit_start >= 0
      ? explicit_start
      : resolve_budget_start(
          round_entry_counts,
          round_ids.length,
          VISIBLE_ENTRY_BUDGET,
          MIN_VISIBLE_ROUNDS,
        );
  const visible_round_ids = useMemo(() => round_ids.slice(start_index), [round_ids, start_index]);

  // 用户离开跟随态后钉住当前起点，尾部继续追加时不卸载正在阅读的轮次。
  useEffect(() => {
    if (follow_latest || window_start_round_id !== null) return;
    const current_start_id = round_ids[start_index];
    if (current_start_id !== undefined) set_window_start_round_id(current_start_id);
  }, [follow_latest, round_ids, start_index, window_start_round_id]);

  // 子时间线已提交后，在浏览器绘制前恢复阅读锚点或完成跨窗跳转。
  useLayoutEffect(() => {
    const container = conversation_ref.current;
    if (container === null) return;
    const anchor = pending_anchor_ref.current;
    if (anchor !== null) {
      container.scrollTop = anchor.top + (container.scrollHeight - anchor.height);
      pending_anchor_ref.current = null;
    }
    const jump_round_id = pending_jump_round_id_ref.current;
    if (jump_round_id !== null) {
      scroll_to_round(container, jump_round_id);
      pending_jump_round_id_ref.current = null;
    }
  }, [conversation_ref, visible_round_ids]);

  const handle_scroll = useCallback(
    (container: HTMLElement): void => {
      if (
        follow_latest ||
        start_index === 0 ||
        container.scrollTop > TOP_EXPAND_THRESHOLD_PX ||
        pending_anchor_ref.current !== null
      ) {
        return;
      }
      const next_start = resolve_budget_start(
        round_entry_counts,
        start_index,
        VISIBLE_ENTRY_BUDGET,
        MIN_VISIBLE_ROUNDS,
      );
      const next_start_id = round_ids[next_start];
      if (next_start_id === undefined) return;
      pending_anchor_ref.current = { height: container.scrollHeight, top: container.scrollTop };
      set_window_start_round_id(next_start_id);
    },
    [follow_latest, round_entry_counts, round_ids, start_index],
  );

  const jump_to_round = useCallback(
    (round_id: string): void => {
      const container = conversation_ref.current;
      if (container === null) return;
      deactivate_follow();
      const target_index = round_ids.indexOf(round_id);
      if (target_index < 0) return;
      if (target_index >= start_index) {
        scroll_to_round(container, round_id);
        return;
      }
      pending_anchor_ref.current = null;
      pending_jump_round_id_ref.current = round_id;
      set_window_start_round_id(round_ids[Math.max(0, target_index - 1)] ?? round_id);
    },
    [conversation_ref, deactivate_follow, round_ids, start_index],
  );

  return { visible_round_ids, handle_scroll, jump_to_round };
}

/** 从指定尾端向前满足条目预算与最少轮次数，两项都满足后停止。 */
function resolve_budget_start(
  round_entry_counts: readonly number[],
  end_index: number,
  entry_budget: number,
  minimum_rounds: number,
): number {
  let start = end_index;
  let entries = 0;
  let rounds = 0;
  while (start > 0 && (entries < entry_budget || rounds < minimum_rounds)) {
    start--;
    entries += round_entry_counts[start] ?? 1;
    rounds++;
  }
  return start;
}

/** 定位已挂载轮次，并沿用用户的减少动态效果偏好。 */
function scroll_to_round(container: HTMLElement, round_id: string): void {
  const target = [...container.querySelectorAll<HTMLElement>("[data-agent-round-id]")].find(
    (element) => element.dataset.agentRoundId === round_id,
  );
  if (target === undefined) return;
  const top = Math.max(
    0,
    target.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop -
      AGENT_ROUND_JUMP_TOP_OFFSET_PX,
  );
  const reduced_motion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  container.scrollTo({ top, behavior: reduced_motion ? "auto" : "smooth" });
}
