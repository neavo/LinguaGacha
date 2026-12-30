import { clearCache } from "@chenglou/pretext";
import {
  image_text_stroke_color,
  image_text_stroke_width,
  type ImageTextFontInfo,
  type ImageTextPage,
  type ImageTextRect,
  type ImageTextRegion,
} from "../shared/image-text";
import { plan_image_text, resolve_image_text_font } from "./image-text-plan";

const MAX_ATLAS_WIDTH = 2048; // 控制单张图集纹理宽度，避免超大画布撞 Skia/GPU 上限
const MAX_ATLAS_HEIGHT = 4096; // 控制单张图集纹理高度，4K 超大单泡自动独占一张
const ATLAS_GAP = 2; // 气泡间留白像素，防止抗锯齿边缘互相渗透

/** 单张图集内单个区域的定位与最终字号。 */
export type ImageTextSheetItem = {
  pageIndex: number;
  regionIndex: number;
  rect: ImageTextRect;
  fontSize: number;
};

/** 单张 Atlas 图集的像素尺寸与所含区域清单。 */
export type ImageTextSheetPlan = {
  width: number;
  height: number;
  items: ImageTextSheetItem[];
};

/** 宿主用于按序挂载截图的整批图集计划。 */
export type ImageTextBatchPlan = {
  sheets: ImageTextSheetPlan[];
};

/** 浏览器侧暂存的单个已排版区域条目。 */
type MountedSheetItem = {
  pageIndex: number;
  regionIndex: number;
  region: ImageTextRegion;
  planned: NonNullable<ReturnType<typeof plan_image_text>>;
  rect: ImageTextRect;
};

/** 浏览器侧暂存的单张待挂载图集。 */
type MountedSheet = {
  width: number;
  height: number;
  items: MountedSheetItem[];
};

/** Chromium Local Font Access API 返回的单字面摘要（标准 DOM 类型尚未收录）。 */
type LocalFontFace = {
  family?: unknown;
  style?: unknown;
  fullName?: unknown;
};

let mountedSheets: MountedSheet[] = []; // 本批待按序挂载截图的图集计划，由 prepare_batch 刷新
let usedCustomFont = false; // 标记本批是否触发了本机自定义字体，收尾时释放 Pretext 多字体缓存

/** 在隔离安全上下文中查询本机已安装字体，按 `family` 聚合字重样式与完整名称（含中英文名）。 */
export async function list_local_fonts(): Promise<ImageTextFontInfo[]> {
  const queryLocalFonts = (window as { queryLocalFonts?: () => Promise<LocalFontFace[]> })
    .queryLocalFonts;
  if (typeof queryLocalFonts !== "function") return [];
  const faces = await queryLocalFonts();
  const byFamily = new Map<string, { styles: Set<string>; fullNames: Set<string> }>(); // 按族名去重聚合字重与完整字面名。
  for (const face of faces) {
    const family = typeof face.family === "string" ? face.family.trim() : "";
    if (!family) continue;
    let entry = byFamily.get(family);
    if (!entry) {
      entry = { styles: new Set(), fullNames: new Set() };
      byFamily.set(family, entry);
    }
    if (typeof face.style === "string" && face.style.trim()) entry.styles.add(face.style.trim());
    if (typeof face.fullName === "string" && face.fullName.trim()) {
      entry.fullNames.add(face.fullName.trim());
    }
  }
  return Array.from(byFamily.entries())
    .sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([family, { styles, fullNames }]) => ({
      family,
      styles: Array.from(styles),
      fullNames: Array.from(fullNames),
    }));
}

/** helper 输出 little-endian Float32 距离场，浏览器按原字节读取。 */
function decode_distance(value: string): Float32Array {
  const bytes = Uint8Array.fromBase64(value);
  return new Float32Array(bytes.buffer);
}

/** 批内一次完成全部区域排版并按尺寸封顶装箱为 1 到 N 张紧凑 Atlas。 */
export async function prepare_batch(pages: ImageTextPage[]): Promise<ImageTextBatchPlan> {
  // 内置常规与粗体由隔离内部协议提供，本机字体与缺字回退由 Chromium 原生解析。
  const [regularFaces, boldFaces] = await Promise.all([
    document.fonts.load("400 16px ImageText"),
    document.fonts.load("700 16px ImageText"),
  ]);
  if (!regularFaces.length || !boldFaces.length) throw new Error("Image text font unavailable");

  const verticalMetrics = new Map<string, Map<string, number>>(); // 按字体与字重分桶复用竖排直立步进（单位 em）
  const fontBleed = new Map<string, number>(); // 同批复用外部本机字体的墨盒溢墨率
  usedCustomFont = false;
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
      if (region.font) usedCustomFont = true;
      const distance = decode_distance(region.distance);
      const planned = plan_image_text(region, distance, verticalMetrics, undefined, fontBleed);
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

/** 为直接行容器应用共享字体、字色与可选描边属性，避免拼接 `cssText` 引入字体名注入。 */
function apply_text_style(
  element: HTMLElement,
  region: ImageTextRegion,
  planned: MountedSheetItem["planned"],
): void {
  const font = resolve_image_text_font(region); // 与排版测量同源的字体族链和字重。
  const vertical = planned.direction === "vertical-rl";
  const ink = `rgb(${region.textColor.join(" ")})`; // 文字主色 CSS 值。
  const strokeWidth = image_text_stroke_width(planned.fontSize, region.strokeWidth); // 0 时跳过描边绘制。

  element.style.fontFamily = font.family;
  element.style.fontWeight = String(font.weight);
  element.style.fontSize = `${planned.fontSize}px`;
  element.style.lineHeight = "1";
  element.style.fontSynthesis = "none";
  element.style.whiteSpace = "pre";
  element.style.writingMode = planned.direction;
  if (vertical) element.style.textOrientation = "upright";
  element.style.color = ink;
  if (strokeWidth > 0) {
    const stroke = region.strokeColor
      ? `rgb(${region.strokeColor.join(" ")})`
      : image_text_stroke_color(region.textColor); // 仅在缺少描边色时按字色亮度反色。
    element.style.setProperty("-webkit-text-stroke", `${strokeWidth}px ${stroke}`);
    element.style.setProperty("paint-order", "stroke fill");
  }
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
    const [canvasWidth, canvasHeight] = planned.canvasSize; // 排版画布尺寸（旋转时为紧凑旋正尺寸）。

    const cell = document.createElement("div");
    cell.dataset.pageIndex = String(pageIndex);
    cell.dataset.regionId = region.regionId;
    cell.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${width}px;height:${height}px;overflow:hidden;`;

    // 仅旋转区域嵌套逆变换 stage，外层 cell 保持原图 box 裁剪，使像素门禁原生生效。
    let container = cell;
    if (planned.transform) {
      const { originX, originY, offsetX, offsetY, angle } = planned.transform;
      const stage = document.createElement("div");
      stage.style.cssText = `
        position:absolute;left:0;top:0;width:${canvasWidth}px;height:${canvasHeight}px;
        transform-origin:0 0;transform:translate(${originX}px,${originY}px) rotate(${angle}deg) translate(${offsetX}px,${offsetY}px);
      `;
      cell.append(stage);
      container = stage;
    }
    apply_text_style(container, region, planned);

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

/** 批完成后清空 DOM 与当批图集闭包，并按需回收本机自定义字体的测宽缓存。 */
export function clear_batch(): void {
  mountedSheets = [];
  if (usedCustomFont) {
    clearCache();
    usedCustomFont = false;
  }
  document.body.replaceChildren();
}
