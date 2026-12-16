import { describe, expect, it } from "vitest";
import { resolve_mascot_layers, type MascotFrame } from "./lingua-mascot-animation";
import { SMALL_SHADOW } from "./lingua-mascot-art";
import { ALL_MASCOT_ACTIONS, type MascotStance } from "./lingua-mascot-state";

/** 固定眨眼和落地反馈，单独观察动作、均匀步拍与坐姿节拍。 */
function draw(action: MascotFrame["action"], stance: MascotStance, tick: number) {
  return resolve_mascot_layers({ action, stance, tick, blink: false, bouncing: false });
}

describe("lingua-mascot-animation", () => {
  it("朝向随目标变化，步态按均匀两拍推进，坐姿晃脚由坐下相对拍数驱动", () => {
    const walk = (direction: -1 | 1, walked_ticks: number, tick = 0) =>
      draw("idle", { kind: "walk", direction, walked_ticks }, tick);
    const step_0 = walk(1, 1);
    expect(walk(-1, 1)).not.toEqual(step_0);
    expect(walk(1, 2)).toEqual(step_0); // 每两拍均匀保持同一帧步态
    expect(walk(1, 1, 21)).toEqual(step_0);
    expect(walk(1, 0)).not.toEqual(step_0);
    expect(walk(1, 3)).not.toEqual(step_0);

    // 固定一条时间轴，只改变另一条，区分晃脚和上身动作。
    const sit = (sat_ticks: number, tick: number) => draw("idle", { kind: "sit", sat_ticks }, tick);
    expect(sit(0, 16)).toEqual(sit(0, 0));
    expect(sit(16, 0)).not.toEqual(sit(0, 0));
  });

  it.each(ALL_MASCOT_ACTIONS)("静止站姿与坐姿下 %s 日常动作正常展开", (action) => {
    const stand = { kind: "stand" } as const;
    const sit = { kind: "sit", sat_ticks: 0 } as const;
    const tick = { book: 30, write: 7, tea: 18, inspect: 15, yawn: 25 }[action];
    expect(draw(action, stand, tick)).not.toEqual(draw(action, stand, 0));
    expect(draw(action, sit, tick)).not.toEqual(draw(action, sit, 0));
  });

  it("重摔眩晕时趴地喘气，头顶金星持续转动", () => {
    const stand = { kind: "stand" } as const;
    expect(draw("dizzy", stand, 3)).not.toEqual(draw("dizzy", stand, 0));
    expect(draw("dizzy", stand, 6)).not.toEqual(draw("dizzy", stand, 0));
  });

  it("任务成功时连跳两次，落稳休息后继续庆祝", () => {
    // 只看腾空时缩小的影子，避免把表情或星光变化误当成起跳。
    const airborne = (tick: number) =>
      draw("celebrate", { kind: "stand" }, tick).includes(SMALL_SHADOW);
    expect([3, 8, 10, 30, 47].map(airborne)).toEqual([true, false, true, false, true]);
  });
});
