import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { pixels } from "./inference.mjs";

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
const MAX_BATCH_PAGES = 10; // 素材预算允许时，与 QA 分组对齐。
const MAX_BATCH_BYTES = 64_000_000; // 单批预估素材与距离场载荷上限，防止撑大跨进程帧。
const RENDER_MODES = new Set(["all", "qa", "deliver"]); // 允许的产出模式：全部、仅 QA 或仅交付。
const SMALL_FONT_THRESHOLD = 12; // 报告低字号提示门槛，与技能 QA 挤压核查口径一致。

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
  for (const { relativePath } of pages) {
    outputPaths?.add(`${assetRoot}/${relativePath}`);
    qaPaths?.add(`${relativePath}${QA_SUFFIX}`);
  }

  const target = path.resolve(output);
  if (existsSync(target)) throw new Error(`Image output directory already exists: ${target}`);
  await mkdir(path.dirname(target), { recursive: true });
  const stage = await mkdtemp(path.join(path.dirname(target), ".image-"));
  const paths = { assetRoot, source, stage, scratch: path.join(stage, "scratch") };
  const files = [];
  try {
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
        await Promise.all(sheets.map((file) => rm(file, { force: true })));
        await rm(paths.scratch, { recursive: true, force: true });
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
      smallFontCount: 0, // 实绘字号不大于低字号门槛的区域数。
    };
    for (const { entries } of files) {
      for (const entry of entries) {
        if (entry.output === "translated") {
          summary.translated++;
          if (entry.fontSize === undefined) summary.eraseOnly++;
          else if (entry.fontSize <= SMALL_FONT_THRESHOLD) summary.smallFontCount++;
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
    await rename(stage, target);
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
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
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
function plan_page(page, records, rows, sizes, { assetRoot, scratch }, index) {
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
  const report = {
    pageId: page.pageId,
    path: `${assetRoot}/${page.relativePath}`,
    qa: `${page.relativePath}${QA_SUFFIX}`,
    entries,
  };
  return { page, regions, candidates, layout, report, bytes, scratchBase };
}

/** 宿主按批绘字，合成时直接读取包内原图与图集切片。 */
async function prepare_composition(
  { page, regions, candidates, report, scratchBase },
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
            path: path.join(paths.stage, "qa", report.qa),
            maxEdge: AGENT_IMAGE_MAX_EDGE,
            // 标记全部未出图区域：待译缺译文=warning，消字/排版失败=error，其余保留原图=original。
            marks: report.entries
              .filter(({ output }) => output === "original")
              .map(({ regionId, reason }) => ({
                regionId,
                box: regions.get(regionId).box,
                level:
                  reason === "translation_incomplete" ? "warning" : reason ? "error" : "original",
              })),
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
