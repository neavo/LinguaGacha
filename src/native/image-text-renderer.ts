import {
  image_text_stroke_color,
  image_text_stroke_width,
  type ImageTextPage,
  type ImageTextRect,
  type ImageTextRegion,
} from "../shared/image-text";
import { plan_image_text } from "./image-text-plan";

const MAX_ATLAS_WIDTH = 2048; // 控制单张图集纹理宽度，避免超大画布撞 Skia/GPU 上限
const MAX_ATLAS_HEIGHT = 4096; // 控制单张图集纹理高度，4K 超大单泡自动独占一张
const ATLAS_GAP = 2; // 气泡间留白像素，防止抗锯齿边缘互相渗透

export type ImageTextSheetItem = {
  pageIndex: number;
  regionIndex: number;
  rect: ImageTextRect;
  fontSize: number;
};

export type ImageTextSheetPlan = {
  width: number;
  height: number;
  items: ImageTextSheetItem[];
};

export type ImageTextBatchPlan = {
  sheets: ImageTextSheetPlan[];
};

type MountedSheetItem = {
  pageIndex: number;
  regionIndex: number;
  region: ImageTextRegion;
  planned: NonNullable<ReturnType<typeof plan_image_text>>;
  rect: ImageTextRect;
};

type MountedSheet = {
  width: number;
  height: number;
  items: MountedSheetItem[];
};

let mountedSheets: MountedSheet[] = []; // 本批待按序挂载截图的图集计划，由 prepare_batch 刷新

/** helper 输出 little-endian Float32 距离场，浏览器按原字节读取。 */
function decode_distance(value: string): Float32Array {
  const bytes = Uint8Array.fromBase64(value);
  return new Float32Array(bytes.buffer);
}

/** 批内一次完成全部区域排版并按尺寸封顶装箱为 1 到 N 张紧凑 Atlas。 */
export async function prepare_batch(pages: ImageTextPage[]): Promise<ImageTextBatchPlan> {
  // 字体由隔离内部协议提供，Chromium 负责缺字回退。
  if (!(await document.fonts.load("16px ImageText")).length)
    throw new Error("Image text font unavailable");

  const verticalMetrics = new Map<string, number>(); // 同批复用已测字素的竖排直立步进（单位 em）
  const nextMounted: MountedSheet[] = [];
  let current: MountedSheet | null = null;
  let cursorX = 0; // 当前 Shelf 行水平游标
  let cursorY = 0; // 当前 Shelf 行顶部纵坐标
  let rowHeight = 0; // 当前行最大气泡高度

  /** 开启新图集并复位 Shelf 装箱游标。 */
  const open_sheet = () => {
    current = { width: 0, height: 0, items: [] };
    nextMounted.push(current);
    cursorX = 0;
    cursorY = 0;
    rowHeight = 0;
  };

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex]!;
    for (let regionIndex = 0; regionIndex < page.length; regionIndex++) {
      const region = page[regionIndex]!;
      const distance = decode_distance(region.distance);
      const planned = plan_image_text(region, distance, verticalMetrics);
      if (!planned) continue;

      // Shelf 行装箱：超宽换行，超高开新图集；单泡超界时自然独占一张。
      const [width, height] = region.size;
      if (!current) open_sheet();
      if (cursorX > 0 && cursorX + width > MAX_ATLAS_WIDTH) {
        cursorY += rowHeight + ATLAS_GAP;
        cursorX = 0;
        rowHeight = 0;
      }
      if (current!.items.length > 0 && cursorY + height > MAX_ATLAS_HEIGHT) open_sheet();

      const rect: ImageTextRect = [cursorX, cursorY, width, height];
      current!.items.push({ pageIndex, regionIndex, region, planned, rect });
      current!.width = Math.max(current!.width, cursorX + width);
      current!.height = Math.max(current!.height, cursorY + height);
      cursorX += width + ATLAS_GAP;
      rowHeight = Math.max(rowHeight, height);
    }
  }

  mountedSheets = nextMounted;
  return {
    sheets: nextMounted.map(({ width, height, items }) => ({
      width,
      height,
      items: items.map(({ pageIndex, regionIndex, rect, planned }) => ({
        pageIndex,
        regionIndex,
        rect,
        fontSize: planned.fontSize,
      })),
    })),
  };
}

/** 挂载指定 Atlas 的全部气泡 DOM，每个气泡独立裁剪以与单泡截图像素等价。 */
export function mount_sheet(sheetIndex: number): void {
  const sheet = mountedSheets[sheetIndex];
  if (!sheet) throw new Error(`Missing image text sheet ${sheetIndex}`);

  const root = document.createElement("div");
  root.style.cssText = `position:relative;width:${sheet.width}px;height:${sheet.height}px;`;

  for (const { pageIndex, region, planned, rect } of sheet.items) {
    const [x, y, width, height] = rect;
    const vertical = planned.direction === "vertical-rl";
    const [r, g, b] = region.textColor;
    const ink = `rgb(${r} ${g} ${b})`;
    const stroke = region.strokeColor
      ? `rgb(${region.strokeColor[0]} ${region.strokeColor[1]} ${region.strokeColor[2]})`
      : image_text_stroke_color(region.textColor); // 优先沿用原图实测描边，缺省按字色亮度自动反色。
    const strokeWidth = image_text_stroke_width(planned.fontSize);

    const [canvasWidth, canvasHeight] = planned.canvasSize; // 排版画布尺寸（旋转时为紧凑旋正尺寸）。
    const textStyle = `
      font:${planned.fontSize}px/1 ImageText;font-synthesis:none;
      white-space:pre;writing-mode:${planned.direction};${vertical ? "text-orientation:upright;" : ""}color:${ink};
      -webkit-text-stroke:${strokeWidth}px ${stroke};paint-order:stroke fill;
    `; // 挂载到直接行容器的共享字体与描边样式。

    const cell = document.createElement("div");
    cell.dataset.pageIndex = String(pageIndex);
    cell.dataset.regionId = region.regionId;
    cell.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${width}px;height:${height}px;overflow:hidden;${planned.transform ? "" : textStyle}`;

    // 仅旋转区域嵌套逆变换 stage，外层 cell 保持原图 box 裁剪，使像素门禁原生生效。
    let container = cell;
    if (planned.transform) {
      const { originX, originY, offsetX, offsetY, angle } = planned.transform;
      const stage = document.createElement("div");
      stage.style.cssText = `
        position:absolute;left:0;top:0;width:${canvasWidth}px;height:${canvasHeight}px;
        transform-origin:0 0;transform:translate(${originX}px,${originY}px) rotate(${angle}deg) translate(${offsetX}px,${offsetY}px);
        ${textStyle}
      `;
      cell.append(stage);
      container = stage;
    }

    for (const line of planned.lines) {
      const element = document.createElement("span");
      element.style.position = "absolute";
      for (const part of line.parts) {
        if (part.combined) {
          const mark = document.createElement("span");
          mark.style.textCombineUpright = "all";
          mark.textContent = part.text;
          element.append(mark);
        } else {
          element.append(part.text);
        }
      }
      if (vertical) {
        element.style.left = canvasWidth - line.slot.blockStart - planned.fontSize + "px";
        element.style.top = line.inlineStart + "px";
      } else {
        element.style.left = line.inlineStart + "px";
        element.style.top = line.slot.blockStart + "px";
      }
      container.append(element);
    }
    root.append(cell);
  }

  document.body.replaceChildren(root);
}

/** 批完成后清空 DOM 与当批图集闭包，避免常驻窗口持续持有大对象引用。 */
export function clear_batch(): void {
  mountedSheets = [];
  document.body.replaceChildren();
}
