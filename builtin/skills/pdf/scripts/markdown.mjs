import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeStringify from "rehype-stringify";
import { visit } from "unist-util-visit";

import { cjk } from "@streamdown/cjk";
import { createMathPlugin } from "@streamdown/math";
import { remarkAlert } from "remark-github-blockquote-alert";
import { escapeText } from "entities";
import { readFileSync } from "node:fs";

const math = createMathPlugin({ singleDollarTextMath: true }); // 行内单 `$` 与块级 `$$` 公式插件。

const layout = readFileSync(new URL("./print.css", import.meta.url), "utf8"); // 随包正文排版样式表。
const MATH_CLASSES = new Set(["math-inline", "math-display", "language-math"]); // 与 rehype-katex 触发类名一致。
const IMAGE_ONLY_LINE = /^\s*!\[([^\]]+)\]\(pdf-image:[^)]+\)\s*$/u; // 独立原稿嵌图行，用于检测紧随其后的重复图注。
const EMPHASIZED_CAPTION_LINE = /^(?:\*\*|__|\*|_)[^*_].*(?:\*\*|__|\*|_)$/u; // 整行斜体或加粗包裹的典型独立图注样式。
const FIGURE_PREFIX = /^(?:图|図|그림|Figure|Fig\.?|Abb\.?)\s*\d+\s*[.．:：—\-–]?\s*/iu; // 常见多语种图注编号前缀（不含表注防误杀）。
const BOLD_KV_LINE = /^\*\*[^*\n]{1,40}(?:[：:]\*\*|\*\*\s*[：:])/u; // 易被 CommonMark 软换行折叠的加粗键值行（兼容 `**字段**：` 与 `**Field:**`）。
const INDEX_START_ID = "lg-page-index-start"; // 临时索引页自指锚点，用于精确识别索引页起始页号（哪怕索引页跨多页也不泄漏）。
let katexCss; // 进程级缓存的内联 KaTeX 样式，避免重复读盘与 Base64 编码。

/** 宿主禁止外部资源，仅在包含公式时按进程懒加载并内联一次 KaTeX 字体与样式。 */
function katex_styles() {
  if (katexCss !== undefined) return katexCss;
  const css = new URL("./katex.min.css", import.meta.resolve("katex"));
  katexCss = readFileSync(css, "utf8").replace(
    /src:url\((fonts\/[^)]+\.woff2)\) format\("woff2"\)[^;}]*;?/gu,
    (_declaration, name) => {
      const data = readFileSync(new URL(name, css)).toString("base64");
      return `src:url(data:font/woff2;base64,${data}) format("woff2");`;
    },
  );
  return katexCss;
}

/** 解析引用并核对原稿摘要。区域边界在 MuPDF 渲染时统一检查。 */
function read_image_reference(value, digest) {
  const match = /^pdf-image:([a-f0-9]{64})\/(\d+)\/([\d.]+),([\d.]+),([\d.]+),([\d.]+)$/u.exec(
    value,
  );
  if (!match || match[1] !== digest)
    throw new Error("PDF image must reference this source document.");
  return {
    page: Number(match[2]),
    x: Number(match[3]),
    y: Number(match[4]),
    width: Number(match[5]),
    height: Number(match[6]),
  };
}

/** 校验旋转后原页坐标区域是否落在目标页尺寸内（留 `1e-6` 容差防浮点尾差）。 */
export function is_pdf_region_in_bounds(region, bounds) {
  return (
    [region.x, region.y, region.width, region.height].every(Number.isFinite) &&
    region.x >= 0 &&
    region.y >= 0 &&
    region.width > 0 &&
    region.height > 0 &&
    region.x + region.width <= bounds.width + 1e-6 &&
    region.y + region.height <= bounds.height + 1e-6
  );
}

/** 校验并收集每个原页的首尾锚点与特殊视觉元素（图/表/公式）锚点，不改变任何 DOM 结构与样式选择器。 */
function pdf_markdown(markdown, digest, prefix) {
  const images = new Map(); // `pdf-image:...` 引用串 -> 原页裁剪区域，去重供渲染阶段取图。
  let heading = 0; // 沿用页内标题序号锚点，注释标题不占用正文序号。
  let hasMath = false; // 标记本页是否含公式，决定是否内联 KaTeX 样式。
  let startId = null; // 本原页首个顶层元素 id，供打印后反算真实起始输出页。
  let endId = null; // 本原页末个顶层元素 id，供打印后反算真实结束输出页。
  const markers = []; // 本原页特殊视觉元素锚点列表：`[{ id, feature }]`。
  const processor = unified()
    .use(remarkParse)
    .use(cjk.remarkPluginsBefore)
    .use(remarkGfm)
    .use(cjk.remarkPluginsAfter)
    .use([math.remarkPlugin])
    .use(remarkAlert)
    .use(remarkRehype, {
      clobberPrefix: prefix,
      footnoteLabel: "↩",
      footnoteBackLabel: "↩",
      footnoteLabelProperties: { className: ["footnote-label"] },
      handlers: { html: (_state, node) => ({ type: "text", value: node.value }) },
    })
    .use(() => (tree) => {
      visit(tree, "element", (node) => {
        if (
          !hasMath &&
          Array.isArray(node.properties.className) &&
          node.properties.className.some((name) => MATH_CLASSES.has(String(name)))
        )
          hasMath = true;
        if (/^h[1-6]$/u.test(node.tagName) && node.properties.id !== "footnote-label")
          node.properties.id = `${prefix}heading-${++heading}`;
        if (node.properties.id === "footnote-label") node.properties.id = `${prefix}footnote-label`;
        if (node.properties.ariaDescribedBy)
          node.properties.ariaDescribedBy = [`${prefix}footnote-label`];
        if (node.tagName === "a") {
          const url = String(node.properties.href ?? "");
          if (!/^(https?:\/\/|mailto:|#)[^\s]*$/u.test(url))
            throw new Error("Unsupported PDF link.");
          if (url.startsWith("#") && !url.startsWith(`#${prefix}`))
            node.properties.href = `#${prefix}${url.slice(1)}`;
        }
        if (node.tagName === "img") {
          const url = String(node.properties.src);
          const alt = String(node.properties.alt ?? "");
          images.set(url, read_image_reference(url, digest));
          const picture = {
            type: "element",
            tagName: "img",
            properties: { ...node.properties },
            children: [],
          };
          node.tagName = "figure";
          node.properties = {};
          node.children = [
            picture,
            ...(alt
              ? [
                  {
                    type: "element",
                    tagName: "figcaption",
                    properties: {},
                    children: [{ type: "text", value: alt }],
                  },
                ]
              : []),
          ];
          // 新建的 img 已校验，跳过子树以免再次包装。
          return "skip";
        }
        return undefined;
      });
      // figure 不能放进 p。按图文顺序拆开，避免 Chromium 修复 HTML 后改变分页。
      visit(tree, "element", (node, index, parent) => {
        if (
          node.tagName !== "p" ||
          !parent ||
          index === undefined ||
          !node.children.some((child) => child.type === "element" && child.tagName === "figure")
        )
          return;
        const blocks = [];
        let inline = [];
        const flush = () => {
          if (inline.length) blocks.push({ ...node, children: inline });
          inline = [];
        };
        for (const child of node.children) {
          if (child.type === "element" && child.tagName === "figure") {
            flush();
            blocks.push(child);
          } else inline.push(child);
        }
        flush();
        parent.children.splice(index, 1, ...blocks);
        return index + blocks.length;
      });
    })
    .use([math.rehypePlugin])
    .use(() => (tree) => {
      /** 复用元素已有 id（如标题锚点），缺失时按页前缀补唯一 id。 */
      const ensure_id = (node, fallback) => {
        const existing = typeof node.properties?.id === "string" ? node.properties.id.trim() : "";
        if (existing) return existing;
        node.properties ??= {};
        node.properties.id = fallback;
        return fallback;
      };
      const topElements = tree.children.filter((child) => child.type === "element");
      if (topElements.length) {
        startId = ensure_id(topElements[0], `${prefix}s`);
        endId = topElements.length === 1 ? startId : ensure_id(topElements.at(-1), `${prefix}e`);
      }
      let seq = 0;
      visit(tree, "element", (node) => {
        if (node.tagName === "figure") {
          markers.push({ id: ensure_id(node, `${prefix}m${++seq}`), feature: "image" });
          return "skip";
        }
        if (node.tagName === "table") {
          markers.push({ id: ensure_id(node, `${prefix}m${++seq}`), feature: "table" });
          return "skip";
        }
        const classes = Array.isArray(node.properties?.className) ? node.properties.className : [];
        if (classes.some((name) => name === "katex-display" || name === "katex")) {
          markers.push({ id: ensure_id(node, `${prefix}m${++seq}`), feature: "math" });
          return "skip";
        }
        return undefined;
      });
    })
    .use(rehypeStringify);
  const result = processor.processSync(markdown);
  // 插件会把公式错误记为消息并输出字面内容；正式译稿必须显式修正错误。
  const failure = result.messages.find((message) => message.source === "rehype-katex");
  if (failure)
    throw new Error(
      `Invalid PDF formula at ${failure.line ?? "?"}:${failure.column ?? "?"}: ${failure.reason}`,
      { cause: failure },
    );
  return { html: String(result), images, hasMath, startId, endId, markers };
}

/** 去掉图注编号前缀、空白与标点，用于判断图片下方短行是否实质重复 alt 文本。 */
function normalize_caption_text(text) {
  return text
    .replace(FIGURE_PREFIX, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();
}

/** 拦截确定性排版错误：图片下方重复图注（alt 已自动生成 figcaption）与连续加粗键值软换行折叠。 */
function validate_markdown_layout(markdown, page) {
  const lines = markdown.split(/\r?\n/u);
  let inFence = false; // 位于围栏代码块内时跳过排版检测。
  let kvStart = 0; // 当前连续加粗键值行的起始 1 基行号。
  let kvRun = 0; // 当前连续加粗键值行计数。
  /** 结算连续加粗键值行段，满 3 行立即拦截避免软换行折叠为文字墙。 */
  const flush_kv = () => {
    if (kvRun >= 3) {
      throw new Error(
        `PDF page ${page}: ${kvRun} consecutive bold key-value lines starting at line ${kvStart} will collapse into one paragraph in Markdown. Use list items (- **Key**: ...) or blank lines.`,
      );
    }
    kvRun = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      flush_kv();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (BOLD_KV_LINE.test(trimmed) && !raw.endsWith("  ") && !raw.endsWith("\\")) {
      if (kvRun === 0) kvStart = i + 1;
      kvRun++;
    } else {
      flush_kv();
    }

    const imgMatch = IMAGE_ONLY_LINE.exec(raw);
    if (!imgMatch) continue;
    const alt = imgMatch[1].trim();
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === "") j++;
    // 若图片后紧随单个引用块（如补充图内标签译文），越过该引用块继续检查其后的重复图注。
    if (j < lines.length && lines[j].trim().startsWith(">")) {
      while (j < lines.length && lines[j].trim().startsWith(">")) j++;
      while (j < lines.length && lines[j].trim() === "") j++;
    }
    if (j >= lines.length) continue;
    const rawNext = lines[j].trim();
    const cleanNext = rawNext.replace(/^[*_]+|[*_]+$/gu, "").trim();
    const normAlt = normalize_caption_text(alt);
    const normNext = normalize_caption_text(cleanNext);
    const hasFigurePrefix = FIGURE_PREFIX.test(cleanNext);
    const exactDuplicate = normAlt.length >= 4 && normNext === normAlt;
    const prefixedDuplicate =
      hasFigurePrefix &&
      normAlt.length >= 4 &&
      normNext.length >= 4 &&
      (normNext.startsWith(normAlt) || normAlt.startsWith(normNext));
    const emphasizedFigureCaption = EMPHASIZED_CAPTION_LINE.test(rawNext) && hasFigurePrefix;
    if (exactDuplicate || prefixedDuplicate || emphasizedFigureCaption) {
      throw new Error(
        `PDF page ${page}: redundant caption line ${j + 1} after ![${alt.slice(0, 30)}](pdf-image:...). Image alt text already renders as <figcaption>; remove the duplicate caption line.`,
      );
    }
  }
  flush_kv();
}

/** 独立编译本页正文和引用，空译稿可接管原页而不生成正文。 */
function render_pdf_page_translation(page, digest) {
  const translation = page.translation;
  if (translation?.kind !== "translate" || !translation.markdown.trim()) return null;
  try {
    return pdf_markdown(translation.markdown, digest, `page-${page.page}-`);
  } catch (error) {
    throw new Error(
      `PDF page ${page.page}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** 离线校验单页译稿语法、公式、链接、`pdf-image:` 边界与确定性排版错误，供子代理写盘前复用。 */
export function validate_pdf_page_markdown(markdown, { page, digest, pageBounds }) {
  if (typeof markdown !== "string") throw new Error(`PDF page ${page}: markdown must be a string.`);
  if (!markdown.trim()) return { imageCount: 0, hasMath: false };
  validate_markdown_layout(markdown, page);
  let compiled;
  try {
    compiled = pdf_markdown(markdown, digest, `page-${page}-`);
  } catch (error) {
    throw new Error(`PDF page ${page}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (pageBounds) {
    for (const [reference, region] of compiled.images) {
      const bounds =
        pageBounds instanceof Map ? pageBounds.get(region.page) : pageBounds[region.page];
      if (!bounds)
        throw new Error(
          `PDF page ${page}: image target page ${region.page} is outside the document (${reference}).`,
        );
      if (!is_pdf_region_in_bounds(region, bounds)) {
        throw new Error(
          `PDF page ${page}: image region exceeds page ${region.page} bounds ${bounds.width}x${bounds.height} (${reference}).`,
        );
      }
    }
  }
  return { imageCount: compiled.images.size, hasMath: compiled.hasMath };
}

/** 预览和导出共用页级校验，空渲染结果交给构建入口表达无产物。 */
export function render_pdf_translation(pages, digest) {
  return pages.map((page) => render_pdf_page_translation(page, digest));
}

/** 正文按原稿可见尺寸打印；宿主提供正文字体，仅含公式时内联 KaTeX 样式。 */
export function render_pdf_html(args) {
  const source_html = args.rendered.map((entry) => entry.html).join("\n"); // 同段多页合并后的原始 HTML。
  const hasMath = args.rendered.some((entry) => entry.hasMath);
  const styles = hasMath ? `${katex_styles()}\n${layout}` : layout;
  const images = new Map(args.rendered.flatMap((entry) => [...entry.images])); // 去重后的跨页嵌图引用表。
  const image_data = new Map(); // `pdf-image:...` 引用串 -> Base64 PNG Data URI。
  for (const [reference, region] of images) {
    const bytes = args.renderImage(region);
    image_data.set(reference, `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`);
  }
  // 只扫描原始 HTML，避免后续替换反复遍历已内嵌的 Base64 数据。
  const html = source_html.replace(/src="(pdf-image:[^"]+)"/g, (attribute, reference) => {
    const data = image_data.get(reference);
    return data === undefined ? attribute : `src="${data}"`;
  });
  // 附带临时定位索引页（首锚点自指以精确界定索引起始页，打印后整段丢弃不进入最终 PDF）。
  const index_html = args.anchors?.length
    ? `\n<div id="${INDEX_START_ID}" style="break-before:page;page-break-before:always;font-size:0;line-height:0">${[INDEX_START_ID, ...args.anchors].map((id) => `<a href="#${escapeText(id)}" style="display:inline-block;width:1pt;height:1pt;font-size:1pt;color:transparent">.</a>`).join("")}</div>`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeText(args.title)}</title><style>${styles}\n@page { size:${args.size.width}pt ${args.size.height}pt; } body { --pdf-page-height:${args.size.height}pt; }</style></head><body class="pdf-document">${html}${index_html}</body></html>`;
}
