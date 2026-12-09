import {
  IMAGE_TEXT_RULES as RULES,
  image_text_stroke_width,
  type ImageTextRegion,
} from "../shared/image-text";

type Span = readonly [start: number, end: number]; // 行内连续可写区间 [start, end)。

const BUBBLE_PADDING_EM = 0.14; // 气泡在打包阶段已内缩外缘，字层外只留克制的阅读留白（单位 em）。
const UNFRAMED_PADDING_EM = 0; // 无框区本身是文字紧框，保留描边与像素门禁余量即可，不叠加气泡内留白。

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
