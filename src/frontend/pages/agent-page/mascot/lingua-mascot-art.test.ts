import { expect, it } from "vitest";
import {
  resolve_mascot_hop_frame,
  resolve_mascot_layers,
  type MascotFrame,
} from "./lingua-mascot-animation";
import { draw_lingua_mascot, MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-art";
import { ALL_MASCOT_ACTIONS, ALL_MASCOT_POSES } from "./lingua-mascot-state";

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
  // 画布边界取决于动作和位移。步态独立计拍，无需与每个动作拍交叉枚举。
  function paint(action: MascotFrame["action"], stance: MascotFrame["stance"], tick: number) {
    const layers = resolve_mascot_layers({
      action,
      stance,
      tick,
      blink: tick === 35 ? "closed" : "open",
      bouncing: false,
    });
    for (const theme of ["light", "dark"] as const) {
      draw_lingua_mascot(canvas, layers, theme);
      expect(canvas.painted).toBe(true);
    }
  }

  const peak = resolve_mascot_hop_frame(0, false);
  for (const action of actions) {
    for (const tick of [0, 2, 4, 8, 11, 16, 18, 21, 25, 27, 29, 31, 33, 35, 38, 44]) {
      paint(action, { kind: "stand" }, tick);
      if (action !== "sleep" && action !== "dragging")
        paint(action, { kind: "jump", direction: 1, hop: peak }, tick);
    }
  }
  for (const direction of [-1, 1] as const) {
    for (let walked_ticks = 0; walked_ticks <= 8; walked_ticks++)
      paint("idle", { kind: "walk", direction, walked_ticks }, 0);
  }
  for (const action of ["idle", "attention", "error", ...ALL_MASCOT_ACTIONS] as const) {
    paint(action, { kind: "sit", sat_ticks: 0 }, 0);
    paint(action, { kind: "sit", sat_ticks: 16 }, 16);
  }
});
