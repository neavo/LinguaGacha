import { expect, it } from "vitest";
import { resolve_mascot_layers, type MascotFrame } from "./lingua-mascot-animation";
import { draw_lingua_mascot, MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-art";
import { ALL_MASCOT_ACTIONS, ALL_MASCOT_POSES, type MascotStance } from "./lingua-mascot-state";

it("各动作在明暗主题下都能绘制，非透明像素有颜色且不超出画布", () => {
  const size = MASCOT_CANVAS_CSS_SIZE;
  const actions = Array.from(
    new Set([...ALL_MASCOT_POSES.filter((pose) => pose !== "working"), ...ALL_MASCOT_ACTIONS]),
  );
  const canvas = {
    fillStyle: "",
    painted: false,
    clearRect() {
      this.painted = false;
    },
    fillRect(x: number, y: number, w: number, h: number) {
      if (!this.fillStyle || x < 0 || y < 0 || x + w > size || y + h > size) {
        throw new Error(`非法像素 (${x}, ${y}) ${this.fillStyle}`);
      }
      this.painted = true;
    },
  };
  for (const action of actions) {
    const stances: MascotStance[] = [{ kind: "stand" }];
    const can_sit =
      action === "idle" ||
      action === "attention" ||
      action === "error" ||
      ALL_MASCOT_ACTIONS.some((daily) => daily === action);
    if (can_sit) {
      stances.push({ kind: "sit", sat_ticks: 0 }, { kind: "sit", sat_ticks: 16 });
    }
    for (const direction of [-1, 1] as const) {
      if (action !== "sleep" && action !== "dragging") stances.push({ kind: "jump", direction });
      if (action === "idle") {
        for (const walked_ticks of [0, 1, 3, 5, 7])
          stances.push({ kind: "walk", direction, walked_ticks });
      }
    }
    for (const stance of stances) {
      for (const tick of action === "celebrate"
        ? [0, 1, 3, 8, 10, 18, 30]
        : [0, 2, 4, 8, 18, 20, 21, 25, 30, 35, 38]) {
        const frame: MascotFrame = { action, stance, tick, blink: tick === 35, bouncing: false };
        const layers = resolve_mascot_layers(frame);
        for (const theme of ["light", "dark"] as const) {
          draw_lingua_mascot(canvas, layers, theme);
          expect(canvas.painted).toBe(true);
        }
      }
    }
  }
});
