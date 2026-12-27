import { mkdir, readFile, writeFile } from "node:fs/promises";
import { remove } from "@lg/utils/fs";
import { existsSync, readdirSync, rmdirSync, statSync } from "node:fs";
import path from "node:path";
import { pixels } from "./inference.mjs";
import { publish_directory } from "./pages.mjs";
import { find_extreme_small_font_ids, is_small_font_entry } from "./qa.mjs";

import {
  AGENT_IMAGE_MAX_EDGE,
  IMAGE_TEXT_RULES,
  ProjectAssetPathIndex,
  read_image_font_sizes,
  read_image_package_manifest,
  read_image_writeback,
  render_image_text,
  select_image_regions,
} from "@lg/image";

const QA_SUFFIX = ".webp"; // 路径冲突检查和实际输出使用同一后缀，保留原扩展名以区分同名页。
const QA_WEBTOON_ASPECT_RATIO = 2.2; // 高度超过宽度 2.2 倍的条漫按宽度保底纵向切段，避免双拼缩成马赛克。
const QA_WEBTOON_SEGMENT_RATIO = 2.0; // 单段条漫目标高宽比（双拼后近似 1:1，单侧保宽 >= 690px）。
const QA_WEBTOON_OVERLAP_RATIO = 0.08; // 相邻切段留白重叠比例，防止腰斩边界文字行。
const QA_WEBTOON_OVERLAP_MAX = 64; // 切段重叠像素上限。
const MAX_BATCH_PAGES = 10; // 素材预算允许时，与渲染批预算对齐。
const MAX_BATCH_BYTES = 64_000_000; // 单批预估素材与距离场载荷上限，防止撑大跨进程帧。
const RENDER_MODES = new Set(["all", "qa", "deliver"]); // 允许的产出模式：全部、仅 QA 或仅交付。

/** 计算单页 QA 预览切段列表；普通页输出单张，超长条漫按宽度保底纵向切段。 */
function plan_qa_segments(relativePath, reportPath, width, height) {
  if (width <= 0 || height <= 0 || height / width <= QA_WEBTOON_ASPECT_RATIO) {
    return [
      { relative: `${relativePath}${QA_SUFFIX}`, y0: 0, y1: height, label: `QA | ${reportPath}` },
    ];
  }
  const segH = Math.max(1, Math.round(width * QA_WEBTOON_SEGMENT_RATIO)); // 单段切图高度。
  const overlap = Math.min(QA_WEBTOON_OVERLAP_MAX, Math.round(width * QA_WEBTOON_OVERLAP_RATIO)); // 段间重叠像素。
  const step = Math.max(1, segH - overlap); // 相邻切段起始纵坐标步长。
  const ranges = [];
  for (let y0 = 0; y0 < height; y0 += step) {
    const y1 = Math.min(height, y0 + segH);
    ranges.push([y0, y1]);
    if (y1 >= height) break;
  }
  return ranges.map(([y0, y1], index) => ({
    relative: `${relativePath}.p${index + 1}${QA_SUFFIX}`,
    y0,
    y1,
    label: `QA ${index + 1}/${ranges.length} | ${reportPath}`,
  }));
}

/** 从同一份快照按模式生成译图、双语双拼图或 QA 对照图。所有目标页成功后才发布目录。 */
export async function render({
  asset_path,
  source,
  input,
  output,
  pageIds,
  fontSizes,
  mode = "all",
}) {
  if (!/\.image$/iu.test(asset_path)) throw new Error("Expected an .image asset path");
  if (!RENDER_MODES.has(mode)) throw new Error(`Invalid image render mode: ${String(mode)}`);
  const emitDeliver = mode !== "qa";
  const emitQa = mode !== "deliver";
  const assetRoot = asset_path.replaceAll("\\", "/").slice(0, -".image".length);
  const { book, records } = read_image_package_manifest(source);
  let pages = book.pages;
  if (pageIds !== undefined) {
    if (!Array.isArray(pageIds) || pageIds.length === 0)
      throw new Error("Expected a non-empty array of image page IDs");
    const requested = new Set(pageIds);
    pages = pages.filter((page) => requested.has(page.pageId));
    if (pages.length !== pageIds.length) throw new Error("Unknown or duplicate image page ID");
  }
  const selected = select_image_regions(book); // 按原稿顺序核对当前版式的写回记录。
  const rows = new Map(records.map(({ pageId, regionId }, row) => [pageId + "/" + regionId, row])); // 映射区域到包内 0 基行号（即工程 row_number）。
  const writeback = read_image_writeback(
    JSON.parse(await readFile(input, "utf8")),
    records.filter(({ pageId, regionId }) => selected.has(pageId + "/" + regionId)),
  );
  const sizes = fontSizes === undefined ? new Map() : read_image_font_sizes(book, fontSizes);
  const byPage = Map.groupBy(writeback, ({ pageId }) => pageId);
  // 仅校验本次实际产出的路径冲突；QA 追加扩展名后可能产生译图目录里没有的文件与目录冲突。
  const outputPaths = emitDeliver ? new ProjectAssetPathIndex() : null;
  const qaPaths = emitQa ? new ProjectAssetPathIndex() : null;
  const previews = new Map(); // 路径预检、报告与实际写图复用同一份切段计划。
  for (const { pageId, relativePath, width, height } of pages) {
    const reportPath = `${assetRoot}/${relativePath}`;
    outputPaths?.add(reportPath);
    if (qaPaths) {
      const segments = plan_qa_segments(relativePath, reportPath, width, height);
      previews.set(pageId, segments);
      for (const seg of segments) qaPaths.add(seg.relative);
    }
  }

  const target = path.resolve(output);
  if (existsSync(target)) {
    // 调用方提前创建的空目录壳安全清理后再原子发布，非空目录或文件仍拒绝覆盖。
    if (statSync(target).isDirectory() && readdirSync(target).length === 0) rmdirSync(target);
    else throw new Error(`Image output directory already exists: ${target}`);
  }
  return publish_directory(target, async (stage) => {
    const paths = { assetRoot, source, stage, previews, scratch: path.join(stage, "scratch") };
    const files = [];
    for (const batch of page_batches(pages, byPage, rows, sizes, paths)) {
      await mkdir(paths.scratch);
      const layoutPlans = batch.filter((plan) => plan.layout); // 本批存在待绘字区域的页
      const paintsByPlan = new Map(); // 页计划到宿主绘字结果列表的映射
      let sheets = []; // 本批宿主生成的临时图集 PNG 路径，批结束后统一清理
      try {
        if (layoutPlans.length) {
          await pixels("text_layout", {
            root: source,
            pages: layoutPlans.map((plan) => plan.layout),
            maximumBytes: IMAGE_TEXT_RULES.maximumMaterialBytes,
          });
          const rendered = await render_image_text(layoutPlans.map((plan) => plan.layout.output));
          sheets = rendered.sheets;
          for (const [index, plan] of layoutPlans.entries()) {
            paintsByPlan.set(plan, rendered.pages[index]);
          }
        }
        const composition = [];
        for (const plan of batch) {
          composition.push(
            await prepare_composition(
              plan,
              paintsByPlan.get(plan) ?? [],
              sheets,
              paths,
              emitDeliver,
              emitQa,
            ),
          );
        }
        await pixels("text_output", { root: source, pages: composition });
      } finally {
        await Promise.all(sheets.map((file) => remove(file, { force: true })));
        await remove(paths.scratch, { recursive: true, force: true });
      }
      for (const { report } of batch) {
        files.push(report);
        console.log(`Image page ${files.length}/${pages.length}: ${report.path}`);
      }
    }
    const summary = {
      translated: 0, // 实际出图区域数（含仅消字）。
      eraseOnly: 0, // 已完成但译文为空白、仅消字不写字的区域数。
      originals: 0, // 保持原图的区域数（主动保留加失败回退）。
      failures: 0, // 带失败 `reason` 的区域数。
      smallFontCount: 0, // 实绘字号不大于低字号门槛（12）的区域数。
      extremeSmallFontCount: 0, // 命中极低字号硬门槛（<= 8、相对同页上四分位或原图字号骤降）的区域数。
    };
    for (const { entries } of files) {
      const extremeIds = find_extreme_small_font_ids(entries);
      for (const entry of entries) {
        if (entry.output === "translated") {
          summary.translated++;
          if (entry.fontSize === undefined) summary.eraseOnly++;
          else if (is_small_font_entry(entry)) summary.smallFontCount++;
          if (extremeIds.has(entry.regionId)) summary.extremeSmallFontCount++;
        } else {
          summary.originals++;
        }
        if (entry.reason) summary.failures++;
      }
    }
    await writeFile(
      path.join(stage, "report.json"),
      JSON.stringify({ asset_path, files, summary }, null, 2),
    );
    return {
      ...(emitDeliver
        ? {
            output_path: path.join(target, "translated"),
            bilingual_output_path: path.join(target, "bilingual"),
          }
        : {}),
      ...(emitQa ? { qa_path: path.join(target, "qa") } : {}),
      report: { path: path.join(target, "report.json"), pages: files.length, summary },
    };
  });
}

/** 按页数和预估素材体积限制在途批次，超出批次预算的单页仍按原有单页限制处理。 */
function* page_batches(pages, byPage, rows, sizes, paths) {
  let batch = [];
  let bytes = 0;
  for (const [index, page] of pages.entries()) {
    const plan = plan_page(page, byPage.get(page.pageId) ?? [], rows, sizes, paths, index);
    if (
      batch.length &&
      (batch.length === MAX_BATCH_PAGES || bytes + plan.bytes > MAX_BATCH_BYTES)
    ) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(plan);
    bytes += plan.bytes;
  }
  if (batch.length) yield batch;
}

/** 从当前版式确定报告条目与待绘字区域。 */
function plan_page(page, records, rows, sizes, { assetRoot, scratch, previews }, index) {
  const regions = new Map(page.regions.map((region) => [region.regionId, region]));
  const entries = [];
  const byRegion = new Map();
  for (const decision of records) {
    const { regionId } = decision;
    const region = regions.get(regionId);
    const entry = {
      regionId,
      row: rows.get(page.pageId + "/" + regionId),
      kind: region.kind,
      box: region.box,
      ...(region.sourceFontSize !== undefined && { sourceFontSize: region.sourceFontSize }),
      output: "original",
    };
    entries.push(entry);
    if (decision.output === "original") continue;
    const patches = region.parts?.map((id) => regions.get(id).patch) ?? [region.patch];
    if (patches.some((patch) => patch === null)) entry.reason = "erase_failed";
    else if (decision.output === null) entry.reason = "translation_incomplete";
    else {
      const { text } = decision;
      const size = sizes.get(page.pageId + "/" + region.regionId);
      const fontSize = size === null ? undefined : (size ?? region.fontSize); // null 只在本次试排恢复自动。
      const lettering = text.trim()
        ? { regionId: region.regionId, text, ...(fontSize !== undefined && { fontSize }) }
        : undefined;
      byRegion.set(regionId, { region, patches, lettering, entry });
    }
  }

  // 报告沿用条目顺序，排版与合成沿用物理顺序。
  const candidates = page.regions.map(({ regionId }) => byRegion.get(regionId)).filter(Boolean);
  const lettering = candidates.flatMap(({ lettering }) => (lettering ? [lettering] : []));
  const scratchBase = path.join(scratch, String(index));
  const layout = lettering.length
    ? { output: `${scratchBase}.lettering.json`, page, lettering }
    : undefined;
  // 按 RGBA 和 Base64 距离场估算暂存体积，布局请求计入预算以避免合批撑大通道帧。
  let bytes = page.width * page.height * 4;
  if (layout) {
    bytes += Buffer.byteLength(JSON.stringify(layout));
    for (const { regionId } of lettering) {
      const [, , width, height] = regions.get(regionId).box;
      bytes += Math.ceil((width * height * 4) / 3) * 4;
    }
  }
  const reportPath = `${assetRoot}/${page.relativePath}`;
  const qaSegments = previews.get(page.pageId);
  const report = {
    pageId: page.pageId,
    path: reportPath,
    width: page.width,
    height: page.height,
    ...(qaSegments && { qaFiles: qaSegments.map((seg) => seg.relative) }),
    entries,
  };
  return { page, regions, candidates, layout, report, qaSegments, bytes, scratchBase };
}

/** 保留原图的区域标注原因，已绘字区域只标出需要复核的极小字号。 */
function qa_marks(entries, regions) {
  const extremeIds = find_extreme_small_font_ids(entries); // 命中极低字号硬门槛的区域编号。
  const marks = [];
  for (const { regionId, output, reason } of entries) {
    const extreme = extremeIds.has(regionId);
    if (output !== "original" && !extreme) continue;
    const level =
      extreme || reason === "translation_incomplete" ? "warning" : reason ? "error" : "original";
    marks.push({ regionId, box: regions.get(regionId).box, level });
  }
  return marks;
}

/** 宿主按批绘字，合成时直接读取包内原图与图集切片。 */
async function prepare_composition(
  { page, regions, candidates, report, qaSegments, scratchBase },
  pagePaints,
  sheets,
  paths,
  emitDeliver,
  emitQa,
) {
  const paints = new Map(pagePaints.map((paint) => [paint.regionId, paint]));

  const patches = [];
  const overlays = [];
  for (const { region, patches: regionPatches, lettering, entry } of candidates) {
    const paint = paints.get(region.regionId);
    // 宿主漏回结果时中止，避免把待绘字的区域仅消字后发布。
    if (lettering && !paint)
      throw new Error(`Missing lettering for ${page.relativePath} region ${region.regionId}`);
    if (paint?.sheet === null) {
      entry.reason = "layout_no_fit";
      continue;
    }
    if (paint) entry.fontSize = paint.fontSize;
    entry.output = "translated";
    patches.push(...regionPatches);
    if (paint) overlays.push({ box: region.box, sheet: sheets[paint.sheet], rect: paint.rect });
  }

  const job = {
    original: path.join(paths.source, page.original),
    width: page.width,
    height: page.height,
    orientation: page.orientation,
    ...(emitDeliver
      ? {
          output: path.join(paths.stage, "translated", report.path),
          bilingual: path.join(paths.stage, "bilingual", report.path),
        }
      : {}),
    ...(emitQa
      ? {
          qa: {
            maxEdge: AGENT_IMAGE_MAX_EDGE,
            segments: qaSegments.map((seg) => ({
              path: path.join(paths.stage, "qa", seg.relative),
              y0: seg.y0,
              y1: seg.y1,
              label: seg.label,
            })),
            marks: qa_marks(report.entries, regions),
          },
        }
      : {}),
  };
  if (patches.length) {
    // 字层写入文件，避免 PNG 数据超过 Python 通道的帧上限。
    job.layers = `${scratchBase}.layers.json`;
    await writeFile(job.layers, JSON.stringify({ patches, overlays }));
  }
  return job;
}
