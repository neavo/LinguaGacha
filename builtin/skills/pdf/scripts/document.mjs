import { createHash } from "node:crypto";
import * as mupdf from "mupdf";

const PDF_MAX_PIXELS = 32_000_000; // 分配位图前限制像素总量，约束单页渲染内存。
const PDF_DEFAULT_RENDER_EDGE = 1600; // 省略 `scale` 时自动填满宿主看图最长边（对齐 `AGENT_IMAGE_MAX_EDGE`）。
const PDF_MAX_AUTO_SCALE = 12; // 防止误裁极小区域时生成无意义高倍率位图。
const IMAGE_BOX_MIN_EDGE = 36; // 过滤图标与公式碎片，保留插图、横幅与图表参考框。
const IMAGE_BOX_MAX_ASPECT = 12; // 过滤书脊装订细边条等极端细长装饰。
const IMAGE_BOX_FULL_PAGE_RATIO = 0.92; // 过滤整页背景底图。
const IMAGE_BOX_MAX_PER_PAGE = 6; // 单页最多保留前 6 个图形参考框，控制提示词密度。

const VECTOR_MIN_EDGE = 48; // 纯矢量图形簇最小边长（pt），过滤孤立小图标与公式边框。
const VECTOR_MIN_PRIMITIVES = 4; // 纯矢量图形簇最小图元数，过滤单框高亮与装饰条。
const VECTOR_CLUSTER_PAD = 18; // 同图矢量图元合并邻近间距（pt）。
const VECTOR_BITMAP_ATTACH_PAD = 16; // 混合图矢量标注与中心位图融合间距（pt）。
const VECTOR_BG_WIDTH_RATIO = 0.88; // 过滤近似整页宽度的背景大底框。
const VECTOR_BG_HEIGHT_RATIO = 0.72; // 过滤近似整页高度的背景大底框。
const HAIRLINE_MAX_THICKNESS = 2.2; // 过滤表格横线、脚注分割线与分栏竖线的最大线宽（pt）。
const HAIRLINE_MIN_HORIZONTAL_LEN = 35; // 过滤表格横线/下划线的最小水平跨度（pt）。
const HAIRLINE_MIN_VERTICAL_LEN = 180; // 过滤分栏竖线的最小垂直跨度（pt）。
const CAPTION_PATTERN = /^(?:Fig\.?|Figure|图|図|그림|Abb\.?|Table|TABLE|表)\s*[0-9IVX]+/iu; // 多语种图题与表题前缀。
const TABLE_CAPTION_PATTERN = /^(?:Table|TABLE|表)\s*[0-9IVX]+/iu; // 表题前缀，用于识别带底色表格框。
const LABEL_MAX_WIDTH = 175; // 图内/图侧短标注最大宽度（pt），排除双栏正文行。
const LABEL_MAX_CHARS = 40; // 图内/图侧短标注最大字符数。
const BODY_BARRIER_MIN_WIDTH = 180; // 作为硬裁切屏障的正文宽行最小宽度（pt）。
const BOX_BREATHING_PAD = 2; // 图形外接框默认呼吸边距与图注避让最小间隙（pt）。

/** 文本视图引用 MuPDF 内存，复制内容后释放。 */
function extract_text(page) {
  const text = page.toStructuredText("");
  try {
    return text.asText().trim();
  } finally {
    text.destroy();
  }
}

/** 原稿身份由字节决定。阅读和渲染共用旋转后的左上角页面坐标。 */
export function read_pdf_document(bytes) {
  const pdf = new mupdf.PDFDocument(bytes);
  try {
    const page_count = pdf.countPages();
    if (page_count === 0) throw new Error("PDF has no pages.");
    const trailer = pdf.getTrailer();
    const labels = trailer.get("Root", "PageLabels");
    const has_labels = !labels.isNull(); // 仅存在 PageLabels 字典时才查询逻辑页码标签。
    labels.destroy();
    trailer.destroy();
    const pages = []; // 按 1 基原稿页序收集的尺寸、旋转与内嵌文本。
    for (let index = 0; index < page_count; index++) {
      const page = pdf.loadPage(index);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const object = page.getObject();
        const rotate = object.getInheritable("Rotate");
        const rotation = ((rotate.asNumber() % 360) + 360) % 360; // 归一化至 `[0, 360)` 度。
        rotate.destroy();
        object.destroy();
        pages.push({
          page: index + 1,
          width: x1 - x0,
          height: y1 - y0,
          rotation,
          label: has_labels ? page.getLabel() : null,
          text: extract_text(page),
        });
      } finally {
        page.destroy();
      }
    }
    return {
      digest: createHash("sha256").update(bytes).digest("hex"),
      pages,
    };
  } finally {
    pdf.destroy();
  }
}

/** 复用单次打开的文档批量渲染多页或裁剪区域，避免重复解析整本 PDF。 */
export function render_pdf_pages(bytes, requests) {
  if (!requests.length) return [];
  const pdf = new mupdf.PDFDocument(bytes);
  try {
    return requests.map((request) => render_pdf_page_from_document(pdf, request));
  } finally {
    pdf.destroy();
  }
}

/** 从独立字节打开原稿渲染单页，供单页调查和预览。 */
export function render_pdf_page(bytes, request) {
  return render_pdf_pages(bytes, [request])[0];
}

/** 交并比或包含占比过高时归并同位叠层（如带遮罩的多层插图），按阅读顺序保留主要框。 */
function deduplicate_image_boxes(boxes) {
  const merged = []; // 归并重叠叠层后的候选参考框列表。
  for (const box of boxes) {
    const existing = merged.find((item) => {
      const ix0 = Math.max(item.x, box.x);
      const iy0 = Math.max(item.y, box.y);
      const ix1 = Math.min(item.x + item.width, box.x + box.width);
      const iy1 = Math.min(item.y + item.height, box.y + box.height);
      const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
      if (inter <= 0) return false;
      const areaA = item.width * item.height;
      const areaB = box.width * box.height;
      const union = areaA + areaB - inter;
      // 满足高交并比（同位双层）或高包含度（图内套小图）时合并外接框。
      return inter / union >= 0.6 || inter / Math.min(areaA, areaB) >= 0.85;
    });
    if (!existing) {
      merged.push({ ...box });
      continue;
    }
    const nx0 = Math.min(existing.x, box.x);
    const ny0 = Math.min(existing.y, box.y);
    const nx1 = Math.max(existing.x + existing.width, box.x + box.width);
    const ny1 = Math.max(existing.y + existing.height, box.y + box.height);
    existing.x = nx0;
    existing.y = ny0;
    existing.width = nx1 - nx0;
    existing.height = ny1 - ny0;
  }
  return merged
    .sort((a, b) => b.width * b.height - a.width * a.height) // 先按面积取前 N 个主图形。
    .slice(0, IMAGE_BOX_MAX_PER_PAGE)
    .sort((a, b) => (Math.abs(a.y - b.y) > 24 ? a.y - b.y : a.x - b.x)); // 再按从上到下、从左到右输出。
}

/** 按邻近间距对矢量图元做空间聚类，把同属一幅架构图/流程图的路径合并为完整候选框。 */
function cluster_vector_boxes(boxes) {
  const clusters = []; // 聚合后的矢量图形簇列表。
  for (const box of boxes) {
    let merged = { ...box, count: 1 };
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      if (
        merged.x0 - VECTOR_CLUSTER_PAD <= c.x1 &&
        merged.x1 + VECTOR_CLUSTER_PAD >= c.x0 &&
        merged.y0 - VECTOR_CLUSTER_PAD <= c.y1 &&
        merged.y1 + VECTOR_CLUSTER_PAD >= c.y0
      ) {
        merged = {
          x0: Math.min(merged.x0, c.x0),
          y0: Math.min(merged.y0, c.y0),
          x1: Math.max(merged.x1, c.x1),
          y1: Math.max(merged.y1, c.y1),
          count: merged.count + c.count,
        };
        clusters.splice(i, 1);
      }
    }
    clusters.push(merged);
  }
  return clusters;
}

/** 仅在页面含候选矢量簇时懒提取文本行坐标，用于滤除表格/侧边栏文字框与图注硬裁切。 */
function read_page_text_lines(page, x0, y0) {
  const stext = page.toStructuredText("");
  let json;
  try {
    json = JSON.parse(stext.asJSON());
  } finally {
    stext.destroy();
  }
  const lines = []; // 归一化到页面左上角坐标系的非空文本行列表。
  for (const blk of json.blocks ?? []) {
    if (blk.type !== "text") continue;
    for (const ln of blk.lines ?? []) {
      const text = (ln.text ?? "").trim();
      if (!text) continue;
      const lx0 = ln.bbox.x - x0;
      const ly0 = ln.bbox.y - y0;
      lines.push({
        text,
        x0: lx0,
        y0: ly0,
        x1: lx0 + ln.bbox.w,
        y1: ly0 + ln.bbox.h,
        w: ln.bbox.w,
        h: ln.bbox.h,
        isCaption: CAPTION_PATTERN.test(text),
      });
    }
  }
  return lines;
}

/** 判断纯矢量簇是否实为带底色的表格、属性数据块或纯文字侧边栏，避免误报或粘连旁边插图。 */
function is_text_or_table_box(box, textLines) {
  const inside = textLines.filter(
    (ln) =>
      ln.x0 >= box.x0 - 4 && ln.x1 <= box.x1 + 4 && ln.y0 >= box.y0 - 4 && ln.y1 <= box.y1 + 4,
  ); // 落在矢量框内部的行。
  const totalChars = inside.reduce((sum, ln) => sum + ln.text.length, 0);
  const longLines = inside.filter((ln) => ln.text.length >= 45).length; // 长正文句行数。
  const textArea = inside.reduce((sum, ln) => sum + ln.w * ln.h, 0);
  const boxArea = (box.x1 - box.x0) * (box.y1 - box.y0);
  const textFillRatio = boxArea > 0 ? textArea / boxArea : 0; // 文本覆盖面积占比。
  const hasTableCaption = textLines.some(
    (ln) =>
      TABLE_CAPTION_PATTERN.test(ln.text) &&
      ln.y1 >= box.y0 - 24 &&
      ln.y0 <= box.y0 + 24 &&
      ln.x0 < box.x1 &&
      ln.x1 > box.x0,
  );
  return (
    hasTableCaption ||
    longLines >= 4 ||
    (inside.length >= 12 && textFillRatio > 0.28) ||
    (totalChars >= 450 && textFillRatio > 0.22)
  );
}

/**
 * 吸收紧贴矢量/混合图的短图内标注（如外侧坐标轴、箭头文字），再按上下紧邻的图注与正文行做硬裁切，
 * 避免裁切框蹭入英文图注或正文字行，同时保证坐标落在页边界内。
 */
function refine_graphic_box(cluster, textLines, pw, ph) {
  let { x0: cx0, y0: cy0, x1: cx1, y1: cy1 } = cluster;
  const origH = cy1 - cy0;
  // 最多迭代 2 轮，将多行外侧标注整体收入外接框（跳过图注、页眉页脚与宽正文行）。
  for (let pass = 0; pass < 2; pass++) {
    for (const ln of textLines) {
      if (ln.isCaption || ln.y0 < ph * 0.045 || ln.y1 > ph * 0.955) continue;
      if (ln.w > LABEL_MAX_WIDTH || ln.text.length > LABEL_MAX_CHARS) continue;
      const hNear = ln.x0 <= cx1 + 22 && ln.x1 >= cx0 - 22;
      const vNear = ln.y0 <= cy1 + 8 && ln.y1 >= cy0 - 12;
      const sideNear =
        ln.y0 >= cy0 - 10 && ln.y1 <= cy1 + 10 && ln.x0 <= cx1 + 28 && ln.x1 >= cx0 - 28;
      if ((hNear && vNear) || sideNear) {
        cx0 = Math.min(cx0, ln.x0);
        cy0 = Math.min(cy0, ln.y0);
        cx1 = Math.max(cx1, ln.x1);
        cy1 = Math.max(cy1, ln.y1);
      }
    }
  }

  let topLimit = 0; // 受上方图注/正文约束的最小合法 y。
  let bottomLimit = ph; // 受下方图注/正文约束的最大合法 y。
  for (const ln of textLines) {
    const isBarrier =
      ln.isCaption || ln.w > BODY_BARRIER_MIN_WIDTH || ln.y1 < ph * 0.05 || ln.y0 > ph * 0.95;
    if (!isBarrier || !(ln.x0 < cx1 + 4 && ln.x1 > cx0 - 4)) continue;
    if (ln.y0 >= cy0 + origH * 0.5 && ln.y0 >= cy1 - 6)
      bottomLimit = Math.min(bottomLimit, ln.y0 - BOX_BREATHING_PAD);
    if (ln.y1 <= cy1 - origH * 0.5 && ln.y1 <= cy0 + 6)
      topLimit = Math.max(topLimit, ln.y1 + BOX_BREATHING_PAD);
  }

  const fx0 = Math.max(0, Math.floor(cx0 - BOX_BREATHING_PAD));
  const fy0 = Math.max(Math.ceil(topLimit), Math.floor(cy0 - BOX_BREATHING_PAD));
  const fx1 = Math.min(Math.floor(pw), Math.ceil(cx1 + BOX_BREATHING_PAD));
  const fy1 = Math.min(Math.floor(bottomLimit), Math.ceil(cy1 + BOX_BREATHING_PAD));
  const width = fx1 - fx0;
  const height = fy1 - fy0;
  if (width < IMAGE_BOX_MIN_EDGE || height < IMAGE_BOX_MIN_EDGE) return null;
  return { x: fx0, y: fy0, width, height };
}

/**
 * 复用已打开的 PDF 文档，用单遍轻量 Device 同时拦截位图与矢量路径，不解码像素即可提取图形参考框。
 * 纯位图页零文本解析开销；含矢量图形页自动过滤表格/侧边栏底框、融合混合图并按图注/正文硬边界裁切。
 */
export function extract_pdf_image_boxes_from_document(pdf, pageNumbers) {
  const count = pdf.countPages(); // 原稿总页数，用于过滤越界页码。
  const targets = pageNumbers
    ? [...new Set(pageNumbers)].filter((p) => Number.isInteger(p) && p >= 1 && p <= count)
    : Array.from({ length: count }, (_, index) => index + 1); // 去重并过滤越界页码。
  const result = {}; // `page -> [{ x, y, width, height }]`，仅记录含有效参考框的页。
  for (const pageNum of targets) {
    const page = pdf.loadPage(pageNum - 1);
    try {
      const [x0, y0, x1, y1] = page.getBounds();
      const pw = x1 - x0; // 旋转后页面可见宽度（pt）。
      const ph = y1 - y0; // 旋转后页面可见高度（pt）。
      const rawBitmaps = []; // 本页过滤后的有效位图框集合。
      const rawVectors = []; // 本页过滤后的有效矢量图元集合。

      /** 过滤整页背景、书脊装饰条、页眉页脚横幅与极细 1D 表格/分栏线，收集候选矢量图元。 */
      const push_vector = (bx0, by0, bx1, by1) => {
        const cx0 = Math.max(0, bx0 - x0);
        const cy0 = Math.max(0, by0 - y0);
        const cx1 = Math.min(pw, bx1 - x0);
        const cy1 = Math.min(ph, by1 - y0);
        const w = cx1 - cx0;
        const h = cy1 - cy0;
        if (w <= 0 || h <= 0) return;
        if (w >= pw * VECTOR_BG_WIDTH_RATIO && h >= ph * VECTOR_BG_HEIGHT_RATIO) return;
        if (h >= ph * 0.82 && w <= pw * 0.3) return;
        if (w >= pw * 0.85 && h <= ph * 0.12 && (cy0 < ph * 0.08 || cy1 > ph * 0.92)) return;
        if (h < HAIRLINE_MAX_THICKNESS && w > HAIRLINE_MIN_HORIZONTAL_LEN) return;
        if (w < HAIRLINE_MAX_THICKNESS && h > HAIRLINE_MIN_VERTICAL_LEN) return;
        rawVectors.push({ x0: cx0, y0: cy0, x1: cx1, y1: cy1 });
      };

      const device = new mupdf.Device({
        fillImage(_image, ctm) {
          // 将单位位图四角 `(0,0),(1,0),(0,1),(1,1)` 经 CTM 映射到页面坐标并扣除页原点 `(x0, y0)`。
          const [a, b, c, d, e, f] = ctm;
          const xs = [e, e + a, e + c, e + a + c];
          const ys = [f, f + b, f + d, f + b + d];
          const cx0 = Math.max(0, Math.min(...xs) - x0);
          const cy0 = Math.max(0, Math.min(...ys) - y0);
          const cx1 = Math.min(pw, Math.max(...xs) - x0);
          const cy1 = Math.min(ph, Math.max(...ys) - y0);
          const width = cx1 - cx0;
          const height = cy1 - cy0;
          if (width < IMAGE_BOX_MIN_EDGE || height < IMAGE_BOX_MIN_EDGE) return;
          if (Math.max(width / height, height / width) > IMAGE_BOX_MAX_ASPECT) return;
          if (width >= pw * IMAGE_BOX_FULL_PAGE_RATIO && height >= ph * IMAGE_BOX_FULL_PAGE_RATIO)
            return;
          // 向下取整并锚定页边界，避免小数页尺寸（如 790.866pt）四舍五入后触发越界校验。
          const x = Math.floor(cx0);
          const y = Math.floor(cy0);
          const rw = Math.min(Math.floor(pw - x), Math.floor(width));
          const rh = Math.min(Math.floor(ph - y), Math.floor(height));
          if (rw < IMAGE_BOX_MIN_EDGE || rh < IMAGE_BOX_MIN_EDGE) return;
          rawBitmaps.push({ x, y, width: rw, height: rh });
        },
        // 不注册 `fillShade`：`mupdf@1.28.6` 同时注册 `fillImage` + `fillPath` + `fillShade` 会在退出 GC 时触发 WASM 释放崩溃，
        // 且矢量渐变图的外轮廓与连线已由 `fillPath` / `strokePath` 完整覆盖。
        fillPath(p, _evenOdd, ctm) {
          const b = p.getBounds(null, ctm);
          if (b && b.every(Number.isFinite)) push_vector(b[0], b[1], b[2], b[3]);
        },
        strokePath(p, stroke, ctm) {
          const b = p.getBounds(stroke, ctm);
          if (b && b.every(Number.isFinite)) push_vector(b[0], b[1], b[2], b[3]);
        },
      });
      try {
        page.run(device, mupdf.Matrix.identity);
        device.close();
      } finally {
        device.destroy();
      }

      const bitmaps = deduplicate_image_boxes(rawBitmaps); // 归并同位叠层后的纯净位图框。
      const candVectors = cluster_vector_boxes(rawVectors).filter((c) => {
        const w = c.x1 - c.x0;
        const h = c.y1 - c.y0;
        return (
          w >= VECTOR_MIN_EDGE &&
          h >= VECTOR_MIN_EDGE &&
          !(w >= pw * 0.9 && h >= ph * VECTOR_BG_HEIGHT_RATIO) &&
          c.count >= VECTOR_MIN_PRIMITIVES
        );
      }); // 满足最小尺寸与图元数的矢量图形候选簇。

      // 无矢量图形候选时直接输出位图框，跳过文本层解析。
      if (!candVectors.length) {
        if (bitmaps.length) result[pageNum] = bitmaps;
        continue;
      }

      const textLines = read_page_text_lines(page, x0, y0);
      // 融合位图前先滤除表格与文字侧边栏矢量框，防止表格底纹粘连相邻插图。
      const validVectors = candVectors.filter((c) => !is_text_or_table_box(c, textLines));
      if (!validVectors.length) {
        if (bitmaps.length) result[pageNum] = bitmaps;
        continue;
      }

      const combined = bitmaps.map((b) => ({
        x0: b.x,
        y0: b.y,
        x1: b.x + b.width,
        y1: b.y + b.height,
        hasVector: false,
        rawBitmap: b,
      }));
      for (const vc of validVectors) {
        let attached = false;
        for (const item of combined) {
          if (item.hasVector && !item.rawBitmap) continue;
          if (
            vc.x0 - VECTOR_BITMAP_ATTACH_PAD <= item.x1 &&
            vc.x1 + VECTOR_BITMAP_ATTACH_PAD >= item.x0 &&
            vc.y0 - VECTOR_BITMAP_ATTACH_PAD <= item.y1 &&
            vc.y1 + VECTOR_BITMAP_ATTACH_PAD >= item.y0
          ) {
            const nx0 = Math.min(item.x0, vc.x0);
            const ny0 = Math.min(item.y0, vc.y0);
            const nx1 = Math.max(item.x1, vc.x1);
            const ny1 = Math.max(item.y1, vc.y1);
            if (nx1 - nx0 < pw * 0.9 && ny1 - ny0 < ph * 0.75) {
              item.x0 = nx0;
              item.y0 = ny0;
              item.x1 = nx1;
              item.y1 = ny1;
              item.hasVector = true;
            }
            attached = true;
            break;
          }
        }
        if (!attached) combined.push({ ...vc, hasVector: true, rawBitmap: null });
      }

      const finalBoxes = []; // 混合与纯矢量框外扩短标注并硬裁切后的最终参考框。
      for (const item of combined) {
        if (!item.hasVector && item.rawBitmap) {
          finalBoxes.push(item.rawBitmap);
          continue;
        }
        const refined = refine_graphic_box(item, textLines, pw, ph);
        if (refined) finalBoxes.push(refined);
      }
      const deduped = deduplicate_image_boxes(finalBoxes);
      if (deduped.length) result[pageNum] = deduped;
    } finally {
      page.destroy();
    }
  }
  return result;
}

/** 从独立字节打开原稿提取图形参考框，供仅需读框的调用方使用。 */
export function extract_pdf_image_boxes(bytes, pageNumbers) {
  const pdf = new mupdf.PDFDocument(bytes);
  try {
    return extract_pdf_image_boxes_from_document(pdf, pageNumbers);
  } finally {
    pdf.destroy();
  }
}

/** 包内批量渲染复用同一文档，只分配目标裁剪区域的像素；省略 `scale` 时自动矢量填满 `1600 px`。 */
export function render_pdf_page_from_document(pdf, request) {
  if (!Number.isInteger(request.page) || request.page < 1 || request.page > pdf.countPages())
    throw new Error("PDF page is outside the document.");
  const page = pdf.loadPage(request.page - 1);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const region = request.region ?? {
      page: request.page,
      x: 0,
      y: 0,
      width: x1 - x0,
      height: y1 - y0,
    };
    const scale =
      request.scale === undefined
        ? Math.min(
            PDF_MAX_AUTO_SCALE,
            PDF_DEFAULT_RENDER_EDGE / Math.max(region.width, region.height),
          )
        : request.scale;
    if (
      ![scale, region.x, region.y, region.width, region.height].every(Number.isFinite) ||
      scale <= 0 ||
      region.page !== request.page ||
      region.x < 0 ||
      region.y < 0 ||
      region.width <= 0 ||
      region.height <= 0 ||
      region.x + region.width > x1 - x0 + 1e-6 ||
      region.y + region.height > y1 - y0 + 1e-6
    )
      throw new Error("PDF region is outside its page.");
    const width = Math.ceil(region.width * scale);
    const height = Math.ceil(region.height * scale);
    if (width * height > PDF_MAX_PIXELS)
      throw new Error("PDF render exceeds pixel limit. Reduce scale or crop the page.");
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
    try {
      pixmap.clear(255);
      const device = new mupdf.DrawDevice(
        [scale, 0, 0, scale, -(x0 + region.x) * scale, -(y0 + region.y) * scale],
        pixmap,
      );
      try {
        page.run(device, mupdf.Matrix.identity);
        device.close();
      } finally {
        device.destroy();
      }
      return pixmap.asPNG();
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}
