import { describe, expect, it } from "vitest";
import { resolve_mascot_layers, type MascotFrame } from "./lingua-mascot-animation";
import { ALL_MASCOT_WORK_ACTIONS, type MascotStance } from "./lingua-mascot-state";

/** 固定眨眼和落地反馈，单独观察动作与步程的关系。 */
function draw(action: MascotFrame["action"], stance: MascotStance, tick: number) {
  return resolve_mascot_layers({ action, stance, tick, blink: false, bouncing: false });
}

describe("lingua-mascot-animation", () => {
  it("朝向随目标变化，步态由实际距离推进，原地等待不换脚", () => {
    const walk = (direction: -1 | 1, walked_px: number, tick = 0) =>
      draw("idle", { kind: "walk", direction, walked_px }, tick);
    const right = walk(1, 4);
    expect(walk(-1, 4)).not.toEqual(right);
    expect(walk(1, 4, 21)).toEqual(right);
    expect(walk(1, 0)).not.toEqual(right);
    expect(walk(1, 8)).not.toEqual(right);
  });

  it.each(ALL_MASCOT_WORK_ACTIONS)("移动中抱稳道具，站定后恢复 %s 动作", (action) => {
    const walk = { kind: "walk", direction: -1, walked_px: 6 } as const;
    const jump = { kind: "jump", direction: 1 } as const;
    const stand = { kind: "stand" } as const;
    const tick = { book: 30, write: 7, tea: 18, inspect: 15 }[action]; // 各取一拍实际操作道具的画面。
    expect(draw(action, walk, tick)).toEqual(draw(action, walk, 0));
    expect(draw(action, jump, tick)).toEqual(draw(action, jump, 0));
    expect(draw(action, stand, tick)).not.toEqual(draw(action, stand, 0));
    expect(draw(action, walk, 0)).not.toEqual(draw("idle", walk, 0));
  });
});
