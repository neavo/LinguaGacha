import {
  IMAGE_TEXT_RULES as RULES,
  image_text_stroke_width,
  type ImageTextRegion,
} from "../shared/image-text";

type Span = readonly [start: number, end: number]; // 行内连续可写区间 [start, end)。

const BUBBLE_PADDING_EM = 0.14; // 气泡在打包阶段已内缩外缘，字层外只留克制的阅读留白（单位 em）。
const UNFRAMED_PADDING_EM = 0; // 无框区本身是文字紧框，保留描边与像素门禁余量即可，不叠加气泡内留白。
const ROTATION_DISTANCE_ALLOWANCE = 0.5; // 旋正采样保守余量（像素），兜住凹角插值误差与旋转斜边抗锯齿展宽。

/** 非零旋转区域的 CSS 逆变换参数，与旋正距离场采样坐标系严格互逆。 */
export type ImageTextTransform = {
  originX: number; // 原图区域连续中心 x。
  originY: number; // 原图区域连续中心 y。
  offsetX: number; // 旋正后有效像素紧凑包围盒左边界。
  offsetY: number; // 旋正后有效像素紧凑包围盒上边界。
  angle: number; // 顺时针旋转角度（度）。
};

/** 将原图欧氏距离场绕中心反向旋正为紧凑画布，使排版引擎零改动复用并还原真实 fillRatio。 */
export function rotate_distance_field(
  size: readonly [number, number],
  distance: Float32Array,
  angle: number,
): { size: [number, number]; distance: Float32Array; transform: ImageTextTransform } | undefined {
  const [width, height] = size;
  const originX = width / 2; // 原图区域连续中心 x。
  const originY = height / 2; // 原图区域连续中心 y。
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);

  // 仅统计有效像素中心旋正后的紧凑包围盒，避免斜框携带大片空白角拉低 fillRatio。
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let y = 0; y < height; y++) {
    const dy = y + 0.5 - originY;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (distance[row + x]! <= 0) continue;
      const dx = x + 0.5 - originX;
      const u = cos * dx + sin * dy;
      const v = -sin * dx + cos * dy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
  }
  if (!Number.isFinite(minU)) return undefined;

  const offsetX = Math.floor(minU - 0.5); // 旋正紧凑画布相对原中心的左偏移。
  const offsetY = Math.floor(minV - 0.5); // 旋正紧凑画布相对原中心的上偏移。
  const rotWidth = Math.ceil(maxU + 0.5) - offsetX; // 至少存在一个有效像素，差值恒 >= 1。
  const rotHeight = Math.ceil(maxV + 0.5) - offsetY;
  const rotated = new Float32Array(rotWidth * rotHeight); // 旋正并扣除保守余量后的距离场。

  /** 越界采样视为区域外（距离 0），供双线性插值安全读邻域。 */
  const sample = (ix: number, iy: number): number =>
    ix >= 0 && ix < width && iy >= 0 && iy < height ? distance[iy * width + ix]! : 0;

  for (let v = 0; v < rotHeight; v++) {
    const lv = v + offsetY + 0.5;
    const row = v * rotWidth;
    for (let u = 0; u < rotWidth; u++) {
      const lu = u + offsetX + 0.5;
      // 逆映射回原图像素网格中心坐标，与 CSS translate(origin) rotate(angle) translate(offset) 严格互逆。
      const gx = originX + cos * lu - sin * lv - 0.5;
      const gy = originY + sin * lu + cos * lv - 0.5;
      const x0 = Math.floor(gx);
      const y0 = Math.floor(gy);
      const fx = gx - x0;
      const fy = gy - y0;
      const top = sample(x0, y0) * (1 - fx) + sample(x0 + 1, y0) * fx;
      const bottom = sample(x0, y0 + 1) * (1 - fx) + sample(x0 + 1, y0 + 1) * fx;
      const value = top * (1 - fy) + bottom * fy;
      if (value > ROTATION_DISTANCE_ALLOWANCE) {
        rotated[row + u] = value - ROTATION_DISTANCE_ALLOWANCE;
      }
    }
  }

  return {
    size: [rotWidth, rotHeight],
    distance: rotated,
    transform: { originX, originY, offsetX, offsetY, angle },
  };
}

/** 沿阅读方向与换行方向对齐的单条安全行带。 */
export type TextSlot = {
  inlineLow: number; // 行带沿阅读方向的最小安全坐标。
  inlineHigh: number; // 行带沿阅读方向的最大安全坐标。
  blockStart: number; // 行带沿换行方向的起始坐标。
  anchor: number; // 气泡重心沿阅读方向的对齐锚点。
};

/** 只在掩码内生成安全行带，竖排从右向左。 */
export function image_text_slots(
  region: Pick<ImageTextRegion, "size" | "direction" | "kind">,
  distance: Float32Array,
) {
  const [width, height] = region.size;
  const vertical = region.direction === "vertical-rl";
  const paddingEm = region.kind === "unframed" ? UNFRAMED_PADDING_EM : BUBBLE_PADDING_EM; // 按区域类型选用阅读留白。
  const inline = vertical ? height : width; // 沿阅读方向的容器跨度。
  const block = vertical ? width : height; // 沿换行方向的容器跨度。
  const maximumFontSize = Math.min(inline, Math.floor(block / (1 + 2 * paddingEm))); // 单行含上下留白时的字号几何上界。
  // 将逻辑阅读/换行坐标映射到物理距离场索引，竖排从右向左。
  const at = (u: number, v: number) =>
    distance[vertical ? u * width + width - 1 - v : v * width + u]!;
  let containerArea = 0;
  let weight = 0;
  let x = 0;
  let y = 0;
  // 细尾巴的距离值小，对主体中心的影响自然较小。
  for (let i = 0; i < distance.length; i++) {
    const value = distance[i]!;
    if (value <= 0) continue;
    containerArea++;
    const mass = value ** 2;
    weight += mass;
    x += ((i % width) + 0.5) * mass;
    y += (Math.floor(i / width) + 0.5) * mass;
  }
  const fillRatio = width * height ? containerArea / (width * height) : 0; // 掩码占外接框面积比，区分椭圆气泡与矩形框。
  const inlineCenter = weight ? (vertical ? y : x) / weight : inline / 2;
  const blockCenter = weight ? (vertical ? width - x / weight : y / weight) : block / 2;

  const spansByMargin = new Map<number, Span[][]>(); // 留边取整，多个字号可以复用同一组区间。
  /** 逐行提取满足留边的连续区间。 */
  function spans(margin: number): Span[][] {
    const cached = spansByMargin.get(margin);
    if (cached) return cached;
    const rows: Span[][] = [];
    for (let v = 0; v < block; v++) {
      const row: Span[] = [];
      for (let u = 0; u < inline;) {
        const start = u;
        while (u < inline && at(u, v) >= margin) u++;
        if (u > start) row.push([start, u]);
        u++;
      }
      rows.push(row);
    }
    spansByMargin.set(margin, rows);
    return rows;
  }

  /** 从可写掩码先扣除字层的像素余量，再留出阅读空间。 */
  function safe_spans(size: number): Span[][] {
    return spans(
      Math.ceil(
        image_text_stroke_width(size) / 2 +
          RULES.antialiasingAllowance +
          RULES.squareDistanceCorrection +
          size * paddingEm,
      ),
    );
  }

  /** 取整条行带都能容纳的区间，优先靠近文字的对齐点。 */
  function band(rows: Span[][], size: number, start: number): TextSlot | undefined {
    let low = 0;
    let high = inline;
    for (let v = start; v < start + size; v++) {
      let best: Span | undefined;
      let bestScore = -Infinity;
      for (const [a, b] of rows[v]!) {
        const left = Math.max(a, low);
        const right = Math.min(b, high);
        if (left >= right) continue;
        const score = right - left - 2 * Math.max(0, left - inlineCenter, inlineCenter - right);
        if (score > bestScore) {
          best = [left, right];
          bestScore = score;
        }
      }
      if (!best) return undefined;
      [low, high] = best;
    }
    return { inlineLow: low, inlineHigh: high, blockStart: start, anchor: inlineCenter };
  }

  /** 居中已试尽时，只生成偏移后的位置。 */
  function* stacks(
    size: number,
    search: boolean,
    maximumLines: number,
  ): IterableIterator<TextSlot[]> {
    const rows = safe_spans(size);
    const pitch = size * RULES.lineHeight;
    for (let count = 1; count <= maximumLines; count++) {
      const extent = (count - 1) * pitch + size;
      const limit = Math.floor(block - extent); // 从这个范围取起点，最后一条行带仍在掩码尺寸内。
      if (limit < 0) break;
      const middle = Math.max(0, Math.min(limit, Math.round(blockCenter - extent / 2)));
      const step = Math.max(1, Math.round(size / 3));
      const starts = search ? [] : [middle];
      if (search) {
        for (let delta = step; delta < Math.max(middle, limit - middle); delta += step) {
          if (middle - delta > 0) starts.push(middle - delta);
          if (middle + delta < limit) starts.push(middle + delta);
        }
        if (middle > 0) starts.push(0);
        if (middle < limit) starts.push(limit);
      }
      for (const start of starts) {
        const slots: TextSlot[] = [];
        for (let i = 0; i < count; i++) {
          const slot = band(rows, size, Math.round(start + i * pitch));
          if (!slot) break;
          slots.push(slot);
        }
        if (slots.length === count) yield slots;
      }
    }
  }

  /** 按真实文字墨盒面积计算占可写容器面积的比例，避免凸包把错顶空白计作有效填充。 */
  function coverage(area: number): number {
    return containerArea ? area / containerArea : 0;
  }

  return { maximumFontSize, fillRatio, coverage, stacks };
}
