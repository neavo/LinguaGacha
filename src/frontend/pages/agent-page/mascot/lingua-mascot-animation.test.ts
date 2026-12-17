import { describe, expect, it } from "vitest";
import {
  resolve_mascot_frame,
  resolve_mascot_hop_frame,
  resolve_mascot_layers,
  type MascotFrame,
} from "./lingua-mascot-animation";
import {
  BOOK,
  EYES,
  INSPECT,
  MOUTH,
  FEET,
  SHADOW,
  SIGNS,
  SITTING_FEET,
  SMALL_SHADOW,
  TEA,
  UNIFORM,
  WRITE,
  type SpriteLayer,
} from "./lingua-mascot-art";
import { MASCOT_TIMING, read_mascot_session_runtime } from "./lingua-mascot-state";

const stand = { kind: "stand" } as const;
const seated = { kind: "sit", sat_ticks: 0 } as const;

/** 单独控制动作拍和步态拍，避免两者恰好同步。 */
function draw(
  action: MascotFrame["action"],
  stance: MascotFrame["stance"],
  tick: number,
  blink: MascotFrame["blink"] = "open",
) {
  return resolve_mascot_layers({ action, stance, tick, blink, bouncing: false });
}

/** 平移只改变原点，用共用的像素矩阵追踪同一部件。 */
function part(layers: readonly SpriteLayer[], sprite: SpriteLayer): SpriteLayer {
  return layers.find((layer) => layer.rows === sprite.rows)!;
}

describe("lingua-mascot-animation", () => {
  it("八拍走完一轮，脚步和坐姿晃脚分别跟随走动和落座时长", () => {
    const walk = (direction: -1 | 1, walked_ticks: number, tick = 0) =>
      draw("idle", { kind: "walk", direction, walked_ticks }, tick);
    const first = walk(1, 1);
    expect(walk(-1, 1)).not.toEqual(first);
    expect(walk(1, 0)).not.toEqual(first);
    expect(walk(1, 2)).not.toEqual(first);
    expect(walk(1, 9, 21)).toEqual(first);

    const sit = (sat_ticks: number, tick: number) => draw("idle", { kind: "sit", sat_ticks }, tick);
    // 坐着呼吸时上身会动，不能拿整张画面判断有没有晃脚。
    expect(sit(0, 16)).toContain(SITTING_FEET.rest[0]);
    expect(sit(16, 0)).not.toContain(SITTING_FEET.rest[0]);
    expect(sit(16, 0)).toContain(SITTING_FEET.rest[1]);
  });

  it("跨阶依次抬脚、收腿和准备落地，姿势不受待机起拍影响", () => {
    const jump = (vy: number, tick: number, on_ground = false) =>
      draw(
        "idle",
        { kind: "jump", direction: 1, hop: resolve_mascot_hop_frame(vy, on_ground) },
        tick,
      );
    const rise = jump(-300, 0);
    const peak = jump(0, 0);
    const fall = jump(300, 0);
    expect(jump(-300, 21)).toEqual(rise);
    expect(part(peak, FEET[0]).y).toBeLessThan(part(rise, FEET[0]).y);
    expect(part(fall, FEET[1]).y).toBeGreaterThan(part(rise, FEET[1]).y);
    expect(peak).not.toContain(SHADOW);
    expect(jump(0, 0, true)).toEqual(expect.arrayContaining([SHADOW, ...FEET]));
  });

  it("写字时脚下平台改变，写字板与握笔的手随身体同步升降", () => {
    const paused = draw("write", stand, 7);
    const airborne = draw(
      "write",
      { kind: "jump", direction: 0, hop: resolve_mascot_hop_frame(0, false) },
      7,
    );
    const changes = [UNIFORM.collar, WRITE.board, WRITE.pencil, WRITE.hand, WRITE.support].map(
      (sprite) => part(airborne, sprite).y - part(paused, sprite).y,
    );
    expect(changes[0]).toBeLessThan(0);
    expect(new Set(changes).size).toBe(1);
  });

  it("常态眨眼先半闭再合眼，睁开时经过同一张半闭画面，减动效下保持睁眼", () => {
    const runtime = read_mascot_session_runtime(() => 0);
    const frame = (tick: number, reduced = false) =>
      resolve_mascot_frame("idle", stand, { ...runtime, tick }, reduced);
    const end = MASCOT_TIMING.BLINK_PERIOD_TICKS;
    const eyes = [EYES.half, EYES.blink, EYES.half, EYES.open];
    eyes.forEach((eye, i) => expect(resolve_mascot_layers(frame(end - 3 + i))).toContain(eye));
    expect(resolve_mascot_layers(frame(end - 2, true))).toContain(EYES.open);
  });

  it("摸头只原地害羞，笑眼不被眨眼覆盖，爱心消失后接上星光", () => {
    const duration = MASCOT_TIMING.HAPPY_DURATION_MS / MASCOT_TIMING.TICK_MS;
    for (let tick = 0; tick < duration; tick++) {
      const layers = draw("happy", stand, tick, "closed");
      expect(layers).toEqual(expect.arrayContaining([SHADOW, ...FEET]));
      expect(part(layers, EYES.shy)).toBeDefined();
    }
    expect(draw("happy", stand, 0)).toContain(SIGNS.heart);
    expect(draw("happy", stand, 18)).toEqual(expect.arrayContaining([SIGNS.spark, SIGNS.glint]));
  });

  it("翻页、观察和哈欠都能在坐姿下完成", () => {
    expect(draw("book", seated, 30)).toContain(BOOK.grip);
    expect(draw("inspect", seated, 15)).toContain(INSPECT.eye);
    expect(part(draw("yawn", seated, 25), MOUTH.yawn)).toBeDefined();
  });

  it("坐着举杯喝完，放杯第一拍就笑，笑容持续一秒", () => {
    const tea = (tick: number) => draw("tea", seated, tick);
    const cup = (tick: number) => part(tea(tick), TEA.cup).y;
    const lower = 30;
    expect(tea(lower - 1)).toContain(EYES.closed);
    expect(cup(lower - 1)).toBeLessThan(cup(0));
    expect(cup(lower)).toBeGreaterThan(cup(lower - 1));
    const end = lower + 1000 / MASCOT_TIMING.TICK_MS;
    for (let tick = lower; tick < end; tick++) {
      expect(tea(tick)).toEqual(expect.arrayContaining([EYES.happy, MOUTH.grin]));
    }
    expect(tea(end)).toContain(EYES.open);
  });

  it("写字时手和笔一起移动，写字板保持不动", () => {
    const dx = (sprite: SpriteLayer) =>
      part(draw("write", stand, 7), sprite).x - part(draw("write", stand, 0), sprite).x;
    expect(dx(WRITE.hand)).not.toBe(0);
    expect(dx(WRITE.pencil)).toBe(dx(WRITE.hand));
    expect(dx(WRITE.board)).toBe(0);
  });

  it("重摔后趴地喘气，金星绕头转动", () => {
    const dizzy = (tick: number) => draw("dizzy", stand, tick);
    expect(part(dizzy(6), EYES.dizzy).y).toBeGreaterThan(part(dizzy(0), EYES.dizzy).y);
    expect(part(dizzy(3), SIGNS.star).x).not.toBe(part(dizzy(0), SIGNS.star).x);
  });

  it("任务成功时连跳两次，落稳休息后继续庆祝", () => {
    // 只看腾空时缩小的影子，避免把表情或星光变化误当成起跳。
    const airborne = (tick: number) => draw("celebrate", stand, tick).includes(SMALL_SHADOW);
    expect([3, 8, 10, 30, 47].map(airborne)).toEqual([true, false, true, false, true]);
  });
});
