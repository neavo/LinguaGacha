import { describe, expect, it } from "vitest";
import { ALL_MASCOT_POSES, ALL_MASCOT_STANCES } from "./lingua-mascot-state";
import { MASCOT_GRID_SIZE, MASCOT_PALETTES, resolve_mascot_layers } from "./lingua-mascot-sprites";

describe("lingua-mascot-sprites", () => {
  it("全部 11 态与 3 种地面姿势正交拼装后像素均落在 28×28 网格内且明暗双主题色键合法", () => {
    const light_keys = new Set([".", " ", ...Object.keys(MASCOT_PALETTES.light)]);
    const dark_keys = new Set([".", " ", ...Object.keys(MASCOT_PALETTES.dark)]);

    for (const pose of ALL_MASCOT_POSES) {
      for (const stance of ALL_MASCOT_STANCES) {
        for (const tick of [0, 2, 3, 5, 6]) {
          const layers = resolve_mascot_layers({
            pose,
            stance,
            tick,
            blink: tick === 5,
            bouncing: false,
          });
          expect(layers.length, `${pose}/${stance}@${tick} 至少包含一层`).toBeGreaterThan(0);
          for (const layer of layers) {
            for (let ry = 0; ry < layer.rows.length; ry++) {
              const row = layer.rows[ry] ?? "";
              const gy = layer.y + ry;
              for (let rx = 0; rx < row.length; rx++) {
                const ch = row[rx] ?? ".";
                expect(light_keys.has(ch), `${pose}/${stance}@${tick} 浅色主题缺失色键 ${ch}`).toBe(
                  true,
                );
                expect(dark_keys.has(ch), `${pose}/${stance}@${tick} 暗色主题缺失色键 ${ch}`).toBe(
                  true,
                );
                if (ch === "." || ch === " ") continue;
                const gx = layer.x + rx;
                expect(gx, `${pose}/${stance}@${tick} x=${gx} 越界`).toBeGreaterThanOrEqual(0);
                expect(gx, `${pose}/${stance}@${tick} x=${gx} 越界`).toBeLessThan(MASCOT_GRID_SIZE);
                expect(gy, `${pose}/${stance}@${tick} y=${gy} 越界`).toBeGreaterThanOrEqual(0);
                expect(gy, `${pose}/${stance}@${tick} y=${gy} 越界`).toBeLessThan(MASCOT_GRID_SIZE);
              }
            }
          }
        }
      }
    }
  });
});
