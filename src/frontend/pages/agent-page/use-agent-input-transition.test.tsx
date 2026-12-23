import { act, type JSX, StrictMode, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPendingQuestion } from "@shared/agent";
import type { AgentComposerHandle } from "./agent-composer";
import { useAgentInputTransition } from "./use-agent-input-transition";

class TestAnimation {
  onfinish: (() => void) | null = null;
  private cancelled = false;
  cancel(): void {
    this.cancelled = true;
  }
  finish(): void {
    if (!this.cancelled) this.onfinish?.();
  }
}

function Probe({
  question,
  suppress_question = false,
}: {
  question: AgentPendingQuestion | null;
  suppress_question?: boolean;
}): JSX.Element {
  const composer = useRef<AgentComposerHandle>(null);
  const layout = useAgentInputTransition(question, composer, true, suppress_question);
  return (
    <div ref={layout.region_ref} style={{ padding: 0 }}>
      <div ref={layout.area_ref}>
        <div ref={layout.status_ref} />
        <div ref={layout.question_ref}>
          {layout.visible_question && <h2 ref={layout.title_ref}>{layout.visible_question.id}</h2>}
        </div>
        <div ref={layout.composer_slot_ref} />
        <button disabled={layout.locked}>发送</button>
      </div>
    </div>
  );
}

const make_q = (id: string): AgentPendingQuestion => ({
  id,
  question: { prompt: "选择范围", options: [{ id: "all", label: "全部" }] },
});

describe("useAgentInputTransition", () => {
  let container: HTMLDivElement;
  let root: Root;
  let animations: TestAnimation[];

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    animations = [];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 720, 120),
    );
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => {
      const anim = new TestAnimation();
      animations.push(anim);
      return anim as unknown as Animation;
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = (question: AgentPendingQuestion | null, suppress_question = false) =>
    act(async () =>
      root.render(
        <StrictMode>
          <Probe question={question} suppress_question={suppress_question} />
        </StrictMode>,
      ),
    );
  const finish = () => act(async () => animations.forEach((a) => a.finish()));

  it("离场完成前保持输入锁，离场中途切入新问题由最新过渡收尾，减少动态效果同步释放", async () => {
    await render(make_q("first"));
    await render(null);
    expect(container.querySelector("h2")?.textContent).toBe("first");
    expect(container.querySelector("button")?.disabled).toBe(true);

    // 离场中途到达新问题继续锁定，随后再次离场完成才释放
    await render(make_q("second"));
    await finish();
    expect(container.querySelector("h2")?.textContent).toBe("second");
    expect(container.querySelector("button")?.disabled).toBe(true);
    await render(null);
    await finish();
    expect(container.querySelector("h2")).toBeNull();
    expect(container.querySelector("button")?.disabled).toBe(false);
    expect((container.firstElementChild as HTMLElement).style.height).toBe("");

    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await render(make_q("reduced"));
    await render(null);
    await finish();
    expect(container.querySelector("h2")).toBeNull();
  });

  it("窗口变化立即结束离场并防旧动画重复收尾，卸载时撤销动画与监听", async () => {
    const remove = vi.spyOn(window, "removeEventListener");
    await render(make_q("first"));
    await render(null);
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(container.querySelector("h2")).toBeNull();
    expect(container.querySelector("button")?.disabled).toBe(false);

    await render(make_q("second"));
    await finish();
    expect(container.querySelector("h2")?.textContent).toBe("second");

    await act(async () => root.render(null));
    expect(animations.every((a) => a.onfinish === null)).toBe(true);
    expect(remove).toHaveBeenCalledWith("resize", expect.any(Function));
  });

  it("抑制提问卡（切入/切出子代理）时同步收敛与恢复定态，不触发底栏变形动画", async () => {
    await render(make_q("q-1"), false);
    const region = container.firstElementChild as HTMLElement;
    expect(region.dataset.question).toBe("true");
    expect(container.querySelector("h2")?.textContent).toBe("q-1");
    expect(container.querySelector("button")?.disabled).toBe(true);
    animations.length = 0;

    // 切入子代理：立即隐藏提问卡并释放输入过渡锁，零动画。
    await render(make_q("q-1"), true);
    expect(animations).toHaveLength(0);
    expect(region.dataset.question).toBe("false");
    expect(container.querySelector("h2")).toBeNull();
    expect(container.querySelector("button")?.disabled).toBe(false);

    // 切回主对话：立即恢复原提问卡且不播放展开动画。
    await render(make_q("q-1"), false);
    expect(animations).toHaveLength(0);
    expect(region.dataset.question).toBe("true");
    expect(container.querySelector("h2")?.textContent).toBe("q-1");
    expect(container.querySelector("button")?.disabled).toBe(true);
  });
});
