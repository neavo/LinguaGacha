import {
  IMAGE_TEXT_RULES as RULES,
  image_text_stroke_width,
  type ImageTextRegion,
} from "../shared/image-text";

type Span = readonly [start: number, end: number]; // 行内连续可写区间 [start, end)。

/** 单一留边下的安全行区间与主体腔体有效跨度（已自动扣除细尾巴与边距）。 */
type SafeArea = {
  rows: Span[][]; // 按换行轴索引的各行连续安全区间。
  firstValid: number; // 首个存在安全区间的换行方向坐标（全空时为 `block`）。
  safeInline: number; // 安全腔体沿阅读方向的最大连续跨度（像素）。
  safeBlock: number; // 安全腔体沿换行方向的有效总跨度（像素）。
};

const BUBBLE_PADDING_EM = 0.14; // 气泡在打包阶段已内缩外缘，字层外只留克制的阅读留白（单位 em）。
const BLOCK_PADDING_EM = 0; // 无框区本身是文字紧框，保留描边与像素门禁余量即可，不叠加气泡内留白。
const ROTATION_DISTANCE_ALLOWANCE = 0.5; // 旋正采样保守余量（像素），兜住凹角插值误差与旋转斜边抗锯齿展宽。

/** 非零旋转区域的 CSS 逆变换参数，与旋正距离场采样坐标系严格互逆。 */
export type ImageTextTransform = {
  originX: number; // 原图区域连续中心 x。
  originY: number; // 原图区域连续中心 y。
  offsetX: number; // 旋正后有效像素紧凑包围盒左边界。
  offsetY: number; // 旋正后有效像素紧凑包围盒上边界。
  angle: number; // 顺时针旋转角度（度）。
};

/** 将原图欧氏距离场绕中心反向旋正为紧凑画布，使排版引擎零改动复用。 */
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

  // 仅统计有效像素中心旋正后的紧凑包围盒，避免斜框携带大片空白角。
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
  const rotWidth = Math.ceil(maxU + 0.5) - offsetX; // 旋正紧凑画布宽（至少含一像素，恒 >= 1）。
  const rotHeight = Math.ceil(maxV + 0.5) - offsetY; // 旋正紧凑画布高（恒 >= 1）。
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

/** 按指定字号懒采样容器内任意位置的安全行带，供逐段流式排布复用 `safe_spans` 缓存。 */
export type TextSlotProbe = {
  block: number; // 沿换行方向的容器总跨度。
  firstValid: number; // 容器内首个存在安全区间的换行方向坐标。
  bandAt: (start: number) => TextSlot | undefined; // 取起始坐标 `start` 处的单条安全行带。
};

/** 只在掩码内生成安全行带，竖排从右向左。 */
export function image_text_slots(
  region: Pick<ImageTextRegion, "size" | "direction" | "kind" | "lineHeight" | "strokeWidth">,
  distance: Float32Array,
  fontBleedEm = 0,
) {
  const [width, height] = region.size;
  const vertical = region.direction === "vertical-rl";
  const paddingEm = region.kind === "block" ? BLOCK_PADDING_EM : BUBBLE_PADDING_EM; // 按区域类型选用阅读留白。
  // 取阅读留白与外部字体溢墨率的较大值：无框兜住像素门禁，气泡不重复扣边压缩字号（内置字体恒为 0）。
  const effectivePaddingEm = Math.max(paddingEm, fontBleedEm);
  const lineHeight = region.lineHeight ?? RULES.lineHeight; // 优先沿用原图测算行距，缺省回退默认行距。
  const inline = vertical ? height : width; // 沿阅读方向的容器跨度。
  const block = vertical ? width : height; // 沿换行方向的容器跨度。
  const maximumFontSize = Math.min(inline, Math.floor(block / (1 + 2 * effectivePaddingEm))); // 单行含上下留白时的字号几何上界。
  // 将逻辑阅读/换行坐标映射到物理距离场索引，竖排从右向左。
  const at = (u: number, v: number) =>
    distance[vertical ? u * width + width - 1 - v : v * width + u]!;
  let containerArea = 0; // 掩码内有效像素总数，用作文字覆盖率分母。
  let weight = 0; // 按距离平方累计的质心总权重。
  let x = 0; // 有效像素加权横坐标累计。
  let y = 0; // 有效像素加权纵坐标累计。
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
  const inlineCenter = weight ? (vertical ? y : x) / weight : inline / 2; // 掩码主体沿阅读方向的加权重心。
  const blockCenter = weight ? (vertical ? width - x / weight : y / weight) : block / 2; // 掩码主体沿换行方向的加权重心。

  const spansByMargin = new Map<number, SafeArea>(); // 留边取整，多个字号可以复用同一组安全区间与腔体跨度。
  /** 逐行提取满足留边的连续区间，并同步统计扣除细尾巴后的安全腔体两轴跨度。 */
  function spans(margin: number): SafeArea {
    const cached = spansByMargin.get(margin);
    if (cached) return cached;
    const rows: Span[][] = [];
    let firstValid = block; // 首个非空安全行坐标，未命中时保持 `block`。
    let lastValid = -1; // 末个非空安全行坐标，未命中时保持 `-1`。
    let safeInline = 0; // 腔体沿阅读方向的最大连续安全跨度。
    for (let v = 0; v < block; v++) {
      const row: Span[] = [];
      for (let u = 0; u < inline;) {
        const start = u;
        while (u < inline && at(u, v) >= margin) u++;
        if (u > start) {
          row.push([start, u]);
          if (u - start > safeInline) safeInline = u - start;
        }
        u++;
      }
      if (row.length > 0) {
        if (firstValid === block) firstValid = v;
        lastValid = v;
      }
      rows.push(row);
    }
    const area: SafeArea = {
      rows,
      firstValid,
      safeInline,
      safeBlock: lastValid >= firstValid ? lastValid - firstValid + 1 : 0,
    };
    spansByMargin.set(margin, area);
    return area;
  }

  /** 从可写掩码先扣除字层的像素余量，再留出阅读空间。 */
  function safe_spans(size: number): SafeArea {
    return spans(
      Math.ceil(
        image_text_stroke_width(size, region.strokeWidth) / 2 +
          RULES.antialiasingAllowance +
          RULES.squareDistanceCorrection +
          size * effectivePaddingEm,
      ),
    );
  }

  /** 返回指定字号下扣除细尾巴与边距后的安全腔体两轴有效跨度。 */
  function safeExtent(size: number): { inline: number; block: number } {
    const { safeInline, safeBlock } = safe_spans(size);
    return { inline: safeInline, block: safeBlock };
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

  /** 构造指定字号的轻量行带探针，供流式逐段排布共享 `safe_spans` 缓存。 */
  function probe(size: number): TextSlotProbe {
    const { rows, firstValid } = safe_spans(size);
    return {
      block,
      firstValid,
      bandAt(start: number): TextSlot | undefined {
        if (start < 0 || start + size > block) return undefined;
        return band(rows, size, start);
      },
    };
  }

  /** 居中或首缘已试尽时，再生成偏移后的位置；顺排无框多行默认贴首缘（横排贴顶 / 竖排贴右）。 */
  function* stacks(
    size: number,
    search: boolean,
    maximumLines: number,
    minimumLines = 1,
    leadingAnchor = false,
  ): IterableIterator<TextSlot[]> {
    const { rows, firstValid } = safe_spans(size);
    const pitch = size * lineHeight; // 相邻行带起点沿换行方向的步进像素。
    for (let count = Math.max(1, minimumLines); count <= maximumLines; count++) {
      const extent = (count - 1) * pitch + size; // 整组行带沿换行方向占用的总像素跨度。
      const limit = Math.floor(block - extent); // 从这个范围取起点，最后一条行带仍在掩码尺寸内。
      if (limit < firstValid) break;
      const middle = Math.max(firstValid, Math.min(limit, Math.round(blockCenter - extent / 2))); // 贴近主体中心的参考起点。
      const primary = leadingAnchor && count > 1 ? firstValid : middle; // 首轮首选起点：顺排无框多行贴首缘，其余居中。
      let starts: number[];
      if (!search) {
        starts = [primary];
      } else {
        const step = Math.max(1, Math.round(size / 3)); // 偏移搜索步长，兼顾精度与候选数。
        const candidates = [middle];
        for (
          let delta = step;
          delta < Math.max(middle - firstValid, limit - middle);
          delta += step
        ) {
          if (middle - delta > firstValid) candidates.push(middle - delta);
          if (middle + delta < limit) candidates.push(middle + delta);
        }
        if (firstValid < limit) candidates.push(firstValid, limit);
        starts = [...new Set(candidates)].filter((value) => value !== primary);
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

  return { maximumFontSize, coverage, safeExtent, stacks, probe };
}
