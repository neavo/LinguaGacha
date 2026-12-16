import { expect, it } from "vitest";
import { resolve_mascot_layers, type MascotFrame } from "./lingua-mascot-animation";
import { draw_lingua_mascot, MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-art";
import {
  ALL_MASCOT_POSES,
  ALL_MASCOT_WORK_ACTIONS,
  type MascotStance,
} from "./lingua-mascot-state";

it("各动作在明暗主题下都能绘制，非透明像素有颜色且不超出画布", () => {
  const size = MASCOT_CANVAS_CSS_SIZE;
  const actions = [
    ...ALL_MASCOT_POSES.filter((pose) => pose !== "working"),
    ...ALL_MASCOT_WORK_ACTIONS,
  ];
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
    const mobile = action === "idle" || ALL_MASCOT_WORK_ACTIONS.some((work) => work === action);
    if (mobile) stances.push({ kind: "sit" });
    for (const direction of [-1, 1] as const) {
      if (action !== "sleep" && action !== "dragging") stances.push({ kind: "jump", direction });
      if (mobile)
        for (const walked_px of [0, 4, 8, 12, 16])
          stances.push({ kind: "walk", direction, walked_px });
    }
    for (const stance of stances) {
      for (const tick of [0, 2, 4, 8, 18, 21, 30, 35, 38]) {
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
