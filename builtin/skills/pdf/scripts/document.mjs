import { createHash } from "node:crypto";
import * as mupdf from "mupdf";

const PDF_MAX_PIXELS = 32_000_000; // 分配位图前限制像素总量，约束单页渲染内存。
const PDF_DEFAULT_RENDER_EDGE = 1600; // 省略 `scale` 时自动填满宿主看图最长边（对齐 `AGENT_IMAGE_MAX_EDGE`）。
const PDF_MAX_AUTO_SCALE = 12; // 防止误裁极小区域时生成无意义高倍率位图。
const IMAGE_BOX_MIN_EDGE = 36; // 过滤图标与公式碎片，保留插图、横幅与图表参考框。
const IMAGE_BOX_MAX_ASPECT = 12; // 过滤书脊装订细边条等极端细长装饰。
const IMAGE_BOX_FULL_PAGE_RATIO = 0.92; // 过滤整页背景底图。
const IMAGE_BOX_MAX_PER_PAGE = 6; // 单页最多保留前 6 个插图参考框，控制提示词密度。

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
    .sort((a, b) => b.width * b.height - a.width * a.height) // 先按面积取前 N 个主插图。
    .slice(0, IMAGE_BOX_MAX_PER_PAGE)
    .sort((a, b) => (Math.abs(a.y - b.y) > 24 ? a.y - b.y : a.x - b.x)); // 再按从上到下、从左到右输出。
}

/** 用轻量自定义 Device 仅拦截位图变换矩阵，不解码像素即可提取旋转后原页坐标参考框。 */
export function extract_pdf_image_boxes(bytes, pageNumbers) {
  const pdf = new mupdf.PDFDocument(bytes);
  try {
    const count = pdf.countPages();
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
        const raw = [];
        const device = new mupdf.Device({
          fillImage(_image, ctm) {
            // 将单位位图四角 `(0,0),(1,0),(0,1),(1,1)` 经 CTM 映射到页面坐标并扣除页原点 `(x0, y0)`。
            const [a, b, c, d, e, f] = ctm;
            const xs = [e, e + a, e + c, e + a + c];
            const ys = [f, f + b, f + d, f + b + d];
            const bx0 = Math.min(...xs) - x0;
            const by0 = Math.min(...ys) - y0;
            const bx1 = Math.max(...xs) - x0;
            const by1 = Math.max(...ys) - y0;
            // 裁切到可见页边界内，避免出血位图产生负坐标或越界宽高。
            const cx0 = Math.max(0, bx0);
            const cy0 = Math.max(0, by0);
            const cx1 = Math.min(pw, bx1);
            const cy1 = Math.min(ph, by1);
            const width = cx1 - cx0;
            const height = cy1 - cy0;
            if (width < IMAGE_BOX_MIN_EDGE || height < IMAGE_BOX_MIN_EDGE) return;
            if (Math.max(width / height, height / width) > IMAGE_BOX_MAX_ASPECT) return;
            if (width >= pw * IMAGE_BOX_FULL_PAGE_RATIO && height >= ph * IMAGE_BOX_FULL_PAGE_RATIO)
              return;
            raw.push({
              x: Math.round(cx0),
              y: Math.round(cy0),
              width: Math.round(width),
              height: Math.round(height),
            });
          },
        });
        try {
          page.run(device, mupdf.Matrix.identity);
          device.close();
        } finally {
          device.destroy();
        }
        const boxes = deduplicate_image_boxes(raw);
        if (boxes.length) result[pageNum] = boxes;
      } finally {
        page.destroy();
      }
    }
    return result;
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
