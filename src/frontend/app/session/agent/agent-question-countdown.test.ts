import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPendingQuestion } from "@shared/agent";
import { AgentQuestionCountdown, AGENT_QUESTION_TIMEOUT_MS } from "./agent-question-countdown";

const question: AgentPendingQuestion = {
  id: "question-1",
  question: {
    prompt: "处理范围",
    options: [
      { id: "one", label: "当前章节" },
      { id: "all", label: "全文" },
    ],
  },
};

const timeout_seconds = AGENT_QUESTION_TIMEOUT_MS / 1_000;

describe("AgentQuestionCountdown", () => {
  let clock: AgentQuestionCountdown;
  const expire = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    expire.mockReset();
    clock = new AgentQuestionCountdown(() => undefined, expire);
  });
  afterEach(() => {
    clock.sync(null, false);
    vi.useRealTimers();
  });

  it("聚焦保留毫秒余量，失焦续计且同一问题快照不重置时间", () => {
    clock.sync(question, true);
    vi.advanceTimersByTime(1_250);
    clock.set_focused(question.id, true);
    vi.advanceTimersByTime(AGENT_QUESTION_TIMEOUT_MS);
    clock.sync(structuredClone(question), true);
    expect(expire).not.toHaveBeenCalled();
    expect(clock.read()?.remainingSeconds).toBe(timeout_seconds - 1);
    clock.set_focused(question.id, false);
    vi.advanceTimersByTime(AGENT_QUESTION_TIMEOUT_MS - 1_251);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledExactlyOnceWith(question);
    vi.advanceTimersByTime(AGENT_QUESTION_TIMEOUT_MS);
    expect(expire).toHaveBeenCalledOnce();
  });

  it("断线冻结，恢复续计，新问题忽略旧焦点回调，清空释放时钟", () => {
    clock.sync(question, true);
    vi.advanceTimersByTime(60_000);
    vi.setSystemTime(Date.now() - AGENT_QUESTION_TIMEOUT_MS); // 系统时钟回拨不增加余量。
    clock.sync(question, false);
    vi.advanceTimersByTime(AGENT_QUESTION_TIMEOUT_MS);
    expect(clock.read()?.remainingSeconds).toBe(timeout_seconds - 60);
    clock.sync(structuredClone(question), true);
    vi.advanceTimersByTime(1_000);
    expect(clock.read()?.remainingSeconds).toBe(timeout_seconds - 61);
    const next = { ...question, id: "question-2" };
    clock.sync(next, true);
    expect(clock.read()).toMatchObject({ id: next.id, remainingSeconds: timeout_seconds });
    clock.set_focused(question.id, true);
    vi.advanceTimersByTime(1_000);
    expect(clock.read()?.remainingSeconds).toBe(timeout_seconds - 1);
    clock.sync(null, true);
    vi.advanceTimersByTime(AGENT_QUESTION_TIMEOUT_MS);
    expect(clock.read()).toBeNull();
    expect(expire).not.toHaveBeenCalled();
  });

  it("临界失焦只排队到期动作，手动受理可先结束计时且恢复快照不重试", () => {
    clock.sync(question, true);
    // 模拟浏览器尚未执行到期回调，焦点事件先到达。
    const deadline = performance.now() + AGENT_QUESTION_TIMEOUT_MS;
    const now = vi.spyOn(performance, "now").mockReturnValue(deadline);
    try {
      clock.set_focused(question.id, true);
      clock.set_focused(question.id, false);
    } finally {
      now.mockRestore();
    }
    expect(expire).not.toHaveBeenCalled();
    clock.stop();
    clock.sync(structuredClone(question), true);
    vi.advanceTimersByTime(AGENT_QUESTION_TIMEOUT_MS);
    expect(expire).not.toHaveBeenCalled();
    expect(clock.read()).toBeNull();
  });
});
