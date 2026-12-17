import type { AgentPendingQuestion } from "@shared/agent";

export const AGENT_QUESTION_TIMEOUT_MS = 5 * 60 * 1_000;
export const AGENT_QUESTION_DEFAULT_OPTION_INDEX = 0;
const COUNTDOWN_REFRESH_MS = 1_000;

export type AgentQuestionCountdownSnapshot = Readonly<{
  id: string;
  remainingSeconds: number;
  remainingPercent: number;
}> | null;

/** 会话内的提问时钟，统一显示余量与到期自动采用默认选项。 */
export class AgentQuestionCountdown {
  private pending: AgentPendingQuestion | null = null;
  private remaining_ms = AGENT_QUESTION_TIMEOUT_MS; // 暂停时的精确余量，运行时由 deadline 结算
  private deadline: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private available = false;
  private focused = false;
  private stopped = false; // 保留当前问题身份，阻止提交后的快照或失焦重新启动计时
  private snapshot: AgentQuestionCountdownSnapshot = null;
  private readonly on_change: () => void;
  private readonly on_expire: (question: AgentPendingQuestion) => void;

  /** 到期动作由会话提交，时钟只维护当前问题的剩余时间。 */
  public constructor(on_change: () => void, on_expire: (question: AgentPendingQuestion) => void) {
    this.on_change = on_change;
    this.on_expire = on_expire;
  }

  /** 返回缓存快照，满足 React 外部订阅的引用稳定要求。 */
  public readonly read = (): AgentQuestionCountdownSnapshot => this.snapshot;

  /** 同一问题的快照恢复保留剩余时间；新问题从完整期限开始。 */
  public sync(question: AgentPendingQuestion | null, available: boolean): void {
    if (question === this.pending && available === this.available) return;
    this.freeze();
    if (question?.id !== this.pending?.id) {
      this.remaining_ms = AGENT_QUESTION_TIMEOUT_MS;
      this.focused = false;
      this.stopped = false;
    }
    this.pending = question;
    this.available = available;
    this.resume();
  }

  /** 焦点回调携带问题身份，离场组件的清理不能影响后续问题。 */
  public set_focused(id: string, focused: boolean): void {
    if (this.pending?.id !== id || this.focused === focused) return;
    this.freeze();
    this.focused = focused;
    this.resume();
  }

  /** 提交一旦受理就结束自动选择；失败后保留问题，交给用户手动重试。 */
  public stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.freeze();
    this.publish();
  }

  /** 暂停和重排共用毫秒结算，避免刷新频率影响实际期限。 */
  private freeze(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.deadline !== null) this.remaining_ms = Math.max(0, this.deadline - performance.now());
    this.deadline = null;
  }

  /** 可交互且输入未聚焦时安排下一次更新，暂停时保留剩余时间。 */
  private resume(): void {
    if (this.pending !== null && !this.stopped && this.available && !this.focused) {
      this.deadline = performance.now() + this.remaining_ms; // 系统时钟调整不改变回答时限。
      // 即使剩余时间为零也异步提交，失焦处理不会同步抢先提交默认答案。
      this.timer = setTimeout(this.tick, Math.min(COUNTDOWN_REFRESH_MS, this.remaining_ms));
    }
    this.publish();
  }

  /** 先关闭到期问题的自动选择，再通知宿主提交默认选项。 */
  private readonly tick = (): void => {
    const pending = this.pending;
    if (pending !== null && this.deadline !== null && performance.now() >= this.deadline) {
      this.stop();
      this.on_expire(pending);
    } else {
      this.freeze();
      this.resume();
    }
  };

  /** 快照内容相同时复用引用，避免重复通知订阅者。 */
  private publish(): void {
    const next: AgentQuestionCountdownSnapshot =
      this.pending === null || this.stopped
        ? null
        : {
            id: this.pending.id,
            remainingSeconds: Math.ceil(this.remaining_ms / 1_000),
            remainingPercent: (this.remaining_ms / AGENT_QUESTION_TIMEOUT_MS) * 100,
          };
    if (
      next?.id === this.snapshot?.id &&
      next?.remainingSeconds === this.snapshot?.remainingSeconds &&
      next?.remainingPercent === this.snapshot?.remainingPercent
    )
      return;
    this.snapshot = next;
    this.on_change();
  }
}
