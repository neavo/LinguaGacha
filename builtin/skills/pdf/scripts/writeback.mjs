import { isDeepStrictEqual } from "node:util";
import * as mupdf from "mupdf";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { printPdf } from "@lg/pdf";
import { read_generic_items } from "@lg/generic";
import { render_pdf_page_from_document } from "./document.mjs";
import { render_pdf_translation, render_pdf_html } from "./markdown.mjs";

const PDF_COORDINATE_DECIMALS = 6; // PDF 内容流只允许十进制数字。

/** 保留 JSON 解码与条目契约检查各自的错误。 */
async function read_json(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

/** 使用当前生成快照的正文和源包中固定的页面定位。 */
export async function build({ directory, itemsPath, output, signal }) {
  const [source_bytes, metadata, source, writeback] = await Promise.all([
    readFile(path.join(directory, "source.pdf")),
    read_json(path.join(directory, "pdf.json")),
    read_json(path.join(directory, "items.json")).then(read_generic_items),
    read_json(itemsPath).then(read_generic_items),
  ]);
  if (
    typeof metadata?.digest !== "string" ||
    typeof metadata?.original_file_name !== "string" ||
    source.length !== writeback.length ||
    !source.length
  )
    throw new Error("PDF source and writeback do not match.");
  // 写回与源记录按原始位置配对，页码可识别误选或重排的输入。
  const pages = source.map((record, index) => {
    const next = writeback[index];
    if (next.page !== record.page) throw new Error(`Invalid PDF item at row ${index}.`);
    const translation =
      record.omit === true
        ? { kind: "omit" }
        : next.message === record.message
          ? null
          : {
              kind: "translate",
              markdown: next.message,
              background: record.background ?? undefined,
            };
    return { ...record, translation };
  });
  // 原稿字节和摘要在封包时确定，摘要用于解析该包的图片引用。
  const assembled = await assemble_pdf({
    title: metadata.original_file_name,
    digest: metadata.digest,
    pages,
    source_bytes,
    signal,
  });
  if (assembled === null) return { path: null, outputPages: 0, pages: [] };
  await writeFile(output, assembled.bytes, { flag: "wx" });
  return {
    path: path.resolve(output),
    outputPages: assembled.outputPages,
    pages: assembled.pages,
  };
}

/** 未处理与确认保留共用原页直通。 */
function is_pdf_original_page(page) {
  return page.translation === null;
}

/** 构造连续译稿段待定位锚点列表（各非空原页起止 + 特殊视觉元素）。 */
function collect_group_anchors(group) {
  const anchors = [];
  for (const { page, rendered } of group) {
    if (rendered.startId) anchors.push({ id: rendered.startId, kind: "start", page });
    if (rendered.endId && rendered.endId !== rendered.startId)
      anchors.push({ id: rendered.endId, kind: "end", page });
    for (const marker of rendered.markers ?? []) {
      anchors.push({ id: marker.id, kind: "feature", page, feature: marker.feature });
    }
  }
  return anchors;
}

/**
 * 从临时索引页的 PDF 内部链接反算真实正文页数，以及每张输出页精确包含的原稿页与视觉特性。
 * 索引页首链接为自指锚点，即便极端小纸张导致索引页跨多页，也能精确截断且零泄漏。
 */
function resolve_group_page_map(printed, group, groupSourcePages, anchors, hasBg) {
  const totalPrinted = printed.countPages();
  /** 索引页缺失或链路异常时的安全回退：段内全部输出页共享本段原稿页与特性并集。 */
  const fallback = (contentCount) => {
    const feats = new Set(
      group.flatMap(({ rendered }) => (rendered.markers ?? []).map((m) => m.feature)),
    );
    if (hasBg) feats.add("background");
    const features = [...feats];
    return {
      contentCount,
      pages: Array.from({ length: contentCount }, () => ({
        sourcePages: groupSourcePages,
        features,
      })),
    };
  };
  if (!anchors.length || totalPrinted <= 1) return fallback(totalPrinted);

  /** 按视觉阅读顺序读取指定页的全部页内 `#` 链接及其解析后的目标 0 基页号。 */
  const collect_page_links = (pageIdx) => {
    const p = printed.loadPage(pageIdx);
    const items = [];
    try {
      for (const link of p.getLinks()) {
        try {
          if (!link.getURI().startsWith("#")) continue;
          const [x0, y0] = link.getBounds();
          items.push({ x0, y0, page: printed.resolveLinkDestination(link).page });
        } finally {
          link.destroy();
        }
      }
    } finally {
      p.destroy();
    }
    items.sort((a, b) => (Math.abs(a.y0 - b.y0) > 0.5 ? a.y0 - b.y0 : a.x0 - b.x0));
    return items;
  };

  let indexStart = totalPrinted - 1; // 临时索引页在 `printed` 中的 0 基起始页号。
  let allEntries = collect_page_links(indexStart); // 索引页收集到的全部内部链接（首项为自指锚点）。
  // 索引页跨多页时，倒序收集直至凑满 `1（自指）+ anchors.length` 条链接。
  while (allEntries.length < anchors.length + 1 && indexStart > 1) {
    indexStart--;
    allEntries = [...collect_page_links(indexStart), ...allEntries];
  }
  const selfDest = allEntries[0]?.page;
  if (selfDest !== indexStart || indexStart < 1) {
    return fallback(totalPrinted - 1);
  }
  const contentCount = indexStart; // 去除末尾索引页后的真实正文输出页数。
  const entries = allEntries.slice(1);
  if (
    entries.length !== anchors.length ||
    entries.some((entry) => entry.page < 0 || entry.page >= contentCount)
  ) {
    return fallback(contentCount);
  }

  const pageSources = Array.from({ length: contentCount }, () => new Set()); // 每张输出页覆盖的原稿页集合。
  const pageFeatures = Array.from({ length: contentCount }, () => new Set()); // 每张输出页含有的视觉特性集合。
  const spans = new Map(); // `sourcePage -> { start, end }`（0 基段内输出页范围）。
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const outIdx = entries[i].page;
    if (anchor.kind === "start") {
      const span = spans.get(anchor.page) ?? { start: outIdx, end: outIdx };
      span.start = Math.min(span.start, outIdx);
      span.end = Math.max(span.end, outIdx);
      spans.set(anchor.page, span);
    } else if (anchor.kind === "end") {
      const span = spans.get(anchor.page) ?? { start: outIdx, end: outIdx };
      span.end = Math.max(span.end, outIdx);
      spans.set(anchor.page, span);
    } else if (anchor.kind === "feature") {
      pageFeatures[outIdx].add(anchor.feature);
      pageSources[outIdx].add(anchor.page);
    }
  }
  for (const [srcPage, { start, end }] of spans.entries()) {
    for (let idx = start; idx <= end; idx++) pageSources[idx].add(srcPage);
  }
  // 前导空译稿页归入紧邻非空原页起始输出页，后随空译稿页归入结束输出页，确保定点复核不漏页。
  for (const entry of group) {
    const span = spans.get(entry.page);
    if (entry.leadingEmpty?.length) {
      const startOut = span ? span.start : 0;
      for (const emptyPage of entry.leadingEmpty) pageSources[startOut].add(emptyPage);
    }
    if (entry.trailingEmpty?.length) {
      const endOut = span ? span.end : 0;
      for (const emptyPage of entry.trailingEmpty) pageSources[endOut].add(emptyPage);
    }
  }
  return {
    contentCount,
    pages: Array.from({ length: contentCount }, (_, idx) => {
      if (hasBg) pageFeatures[idx].add("background");
      const sources = [...pageSources[idx]].sort((a, b) => a - b);
      return {
        sourcePages: sources.length ? sources : groupSourcePages,
        features: [...pageFeatures[idx]],
      };
    }),
  };
}

/** 以原稿副本为输出，预览与正式导出共用这一入口，并记录每页原稿到输出页的真实映射与视觉特性。 */
async function assemble_pdf({ pages, digest, source_bytes, title, signal }) {
  signal?.throwIfAborted();
  if (pages.every(is_pdf_original_page)) {
    return {
      bytes: source_bytes,
      outputPages: pages.length,
      pages: pages.map((page, index) => ({
        outPage: index + 1,
        kind: "original",
        sourcePages: [page.page],
        features: ["original"],
      })),
    };
  }
  const rendered = render_pdf_translation(pages, digest);
  // 所有页均无输出时返回空结果，格式层据此省略文件。
  if (!pages.some((page, index) => is_pdf_original_page(page) || rendered[index] !== null))
    return null;
  const output = new mupdf.PDFDocument(source_bytes);
  try {
    const order = []; // 最后一次重排保留原页对象与批注。
    const pageMap = []; // 精确到每个输出页的原稿页归属与视觉特性表。
    let leadingEmptyPages = []; // 暂存紧邻下一译稿段前的空译稿接管页，避免后页接管前页时丢失映射。
    for (let index = 0; index < pages.length;) {
      signal?.throwIfAborted();
      const page = pages[index];
      const translation = page.translation;
      if (is_pdf_original_page(page)) {
        leadingEmptyPages = [];
        order.push(index++);
        pageMap.push({
          outPage: order.length,
          kind: "original",
          sourcePages: [page.page],
          features: ["original"],
        });
        continue;
      }
      if (translation?.kind !== "translate") {
        leadingEmptyPages = [];
        index++;
        continue;
      }
      if (rendered[index] === null) {
        leadingEmptyPages.push(page.page);
        index++;
        continue;
      }
      // 空译稿跳过打印，连续正文仍可合并排版，同时将前导与后随被接管原页归属到相邻非空原页。
      const size = page; // 本连续排版段采用的页面尺寸基准。
      const group = [
        {
          page: page.page,
          rendered: rendered[index],
          leadingEmpty: [...leadingEmptyPages],
          trailingEmpty: [],
        },
      ]; // 本段待合排打印的非空页面集合。
      const groupSourcePages = [...leadingEmptyPages, page.page]; // 归属本输出段的全部原稿页码。
      leadingEmptyPages = [];
      index++;
      while (index < pages.length) {
        const next = pages[index];
        if (next.translation?.kind !== "translate") break;
        if (rendered[index] === null) {
          group.at(-1).trailingEmpty.push(next.page);
          groupSourcePages.push(next.page);
          index++;
          continue;
        }
        if (
          next.width !== size.width ||
          next.height !== size.height ||
          !isDeepStrictEqual(next.translation.background, translation.background)
        )
          break;
        group.push({
          page: next.page,
          rendered: rendered[index],
          leadingEmpty: [],
          trailingEmpty: [],
        });
        groupSourcePages.push(next.page);
        index++;
      }
      const anchors = collect_group_anchors(group);
      const printed = await print_pdf_group(
        output,
        size,
        group.map((entry) => entry.rendered),
        translation.background,
        { title, signal, anchors: anchors.map((a) => a.id) },
      );
      const map = output.newGraftMap();
      try {
        const offset = output.countPages(); // 新接入页在 `output` 中的起始 0 基页号。
        const { contentCount: printed_count, pages: resolved } = resolve_group_page_map(
          printed,
          group,
          groupSourcePages,
          anchors,
          Boolean(translation.background),
        );
        for (let pageIdx = 0; pageIdx < printed_count; pageIdx++) {
          map.graftPage(-1, printed, pageIdx);
          order.push(offset + pageIdx);
          pageMap.push({
            outPage: order.length,
            kind: "translated",
            sourcePages: resolved[pageIdx].sourcePages,
            features: resolved[pageIdx].features,
          });
        }
        // graftPage 不复制链接。所有目标页存在后重建外链和打印文档内的跳转。
        for (let pageIdx = 0; pageIdx < printed_count; pageIdx++) {
          const srcPage = printed.loadPage(pageIdx);
          const target = output.loadPage(offset + pageIdx);
          try {
            for (const link of srcPage.getLinks()) {
              try {
                let uri = link.getURI();
                if (uri.startsWith("#")) {
                  const destination = printed.resolveLinkDestination(link);
                  if (destination.page < 0 || destination.page >= printed_count) continue; // 跳过失效或指向已丢弃索引页的链接。
                  destination.page += offset;
                  uri = output.formatLinkURI(destination);
                }
                target.createLink(link.getBounds(), uri).destroy();
              } finally {
                link.destroy();
              }
            }
          } finally {
            target.destroy();
            srcPage.destroy();
          }
        }
      } finally {
        map.destroy();
        printed.destroy();
      }
    }
    signal?.throwIfAborted();
    output.rearrangePages(order);
    // 清除被替换原页的不可达对象，不进行流内容去重或图片重压缩。
    const buffer = output.saveToBuffer("garbage=1,compress");
    try {
      return {
        bytes: new Uint8Array(buffer.asUint8Array()),
        outputPages: order.length,
        pages: pageMap,
      };
    } finally {
      buffer.destroy();
    }
  } finally {
    output.destroy();
  }
}

/** 返回完整文档供调用方直接接页，避免中间序列化。调用方负责释放。 */
async function print_pdf_group(source, size, rendered, background, { title, signal, anchors }) {
  const html = render_pdf_html({
    title,
    size,
    rendered,
    anchors,
    renderImage: (region) =>
      render_pdf_page_from_document(source, { page: region.page, scale: 2, region }),
  });
  const bytes = await printPdf(html);
  signal?.throwIfAborted();
  const printed = new mupdf.PDFDocument(bytes);
  try {
    if (background) {
      const image = new mupdf.Image(
        render_pdf_page_from_document(source, {
          page: background.page,
          scale: 2,
          region: background,
        }),
      );
      try {
        apply_pdf_background(printed, image);
      } finally {
        image.destroy();
      }
    }
    return printed;
  } catch (error) {
    printed.destroy();
    throw error;
  }
}

/** 背景按页边界裁切。一组页面共享图像对象。 */
function apply_pdf_background(pdf, image) {
  const reference = pdf.addImage(image);
  try {
    for (let index = 0; index < pdf.countPages(); index++) {
      const page = pdf.loadPage(index);
      const object = page.getObject();
      const resources = object.getInheritable("Resources");
      const contents = object.get("Contents");
      const sequence = pdf.newArray();
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const width = x1 - x0;
        const height = y1 - y0;
        // 按覆盖比例缩放，页面边界负责裁切，图像纵横比保持原值。
        const scale = Math.max(width / image.getWidth(), height / image.getHeight());
        const w = image.getWidth() * scale;
        const h = image.getHeight() * scale;
        let xobjects = resources.get("XObject");
        if (xobjects.isNull()) {
          xobjects.destroy();
          xobjects = pdf.newDictionary();
          resources.put("XObject", xobjects);
        }
        try {
          xobjects.put("LGBackground", reference);
        } finally {
          xobjects.destroy();
        }
        object.put("Resources", resources);
        // PDF 数字不接受指数记法；比例缩放的浮点尾差必须以十进制写入内容流。
        const matrix = [w, 0, 0, h, x0 + (width - w) / 2, y0 + (height - h) / 2]
          .map((value) => value.toFixed(PDF_COORDINATE_DECIMALS))
          .join(" ");
        const stream = pdf.addStream(`q ${matrix} cm /LGBackground Do Q\n`, {});
        try {
          sequence.push(stream); // 背景先绘制，已有正文和插图继续覆盖它。
        } finally {
          stream.destroy();
        }
        if (contents.isArray()) {
          for (let i = 0; i < contents.length; i++) {
            const entry = contents.get(i);
            try {
              sequence.push(entry);
            } finally {
              entry.destroy();
            }
          }
        } else if (!contents.isNull()) sequence.push(contents);
        object.put("Contents", sequence);
      } finally {
        sequence.destroy();
        contents.destroy();
        resources.destroy();
        object.destroy();
        page.destroy();
      }
    }
  } finally {
    reference.destroy();
  }
}
