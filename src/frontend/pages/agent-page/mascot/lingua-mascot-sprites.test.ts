import { describe, expect, it } from "vitest";
import {
  ALL_MASCOT_POSES,
  ALL_MASCOT_STANCES,
  ALL_MASCOT_WORK_ACTIONS,
} from "./lingua-mascot-state";
import { MASCOT_GRID_SIZE, MASCOT_PALETTES, resolve_mascot_layers } from "./lingua-mascot-sprites";

describe("lingua-mascot-sprites", () => {
  it("全部 10 态、4 组工作动作与 4 种下半身姿势正交拼装后像素均落在 28×28 网格内且明暗双主题色键对称合法", () => {
    const light_keys = Object.keys(MASCOT_PALETTES.light).sort();
    const dark_keys = Object.keys(MASCOT_PALETTES.dark).sort();
    expect(dark_keys).toEqual(light_keys);

    const palette_keys = new Set(light_keys);
    const violations: string[] = [];

    for (const pose of ALL_MASCOT_POSES) {
      const work_actions = pose === "working" ? ALL_MASCOT_WORK_ACTIONS : [null];
      for (const work_action of work_actions) {
        for (const stance of ALL_MASCOT_STANCES) {
          // 覆盖 fast/mid/slow 与 book/write/tea/inspect 全部动画帧相位的最小采样拍
          for (const tick of [0, 2, 3, 4, 5, 6, 9, 12, 20]) {
            const layers = resolve_mascot_layers({
              pose,
              stance,
              work_action,
              tick,
              blink: tick === 5,
              bouncing: false,
            });
            const label = `${pose}${work_action ? `:${work_action}` : ""}/${stance}@${tick}`;
            if (layers.length === 0) {
              violations.push(`${label} 未返回绘制层`);
              continue;
            }
            for (const layer of layers) {
              for (let ry = 0; ry < layer.rows.length; ry++) {
                const row = layer.rows[ry] ?? "";
                const gy = layer.y + ry;
                for (let rx = 0; rx < row.length; rx++) {
                  const ch = row[rx] ?? ".";
                  if (ch === "." || ch === " ") continue;
                  const gx = layer.x + rx;
                  if (!palette_keys.has(ch)) {
                    violations.push(`${label} 缺失色键 ${ch}`);
                  }
                  if (gx < 0 || gx >= MASCOT_GRID_SIZE || gy < 0 || gy >= MASCOT_GRID_SIZE) {
                    violations.push(`${label} (${gx},${gy}) 越界`);
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
