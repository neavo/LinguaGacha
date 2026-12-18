import path from "node:path";
import { pixels } from "./inference.mjs";

/** 汇总调用方字体目录、应用随附字体目录与共享点阵字体目录（自动去重）。 */
function resolveFontDirs(extraDirs) {
  const dirs = [
    ...(extraDirs ?? []).map((d) => path.resolve(d)),
    ...(typeof ws !== "undefined" && ws.fontsDirectory ? [path.resolve(ws.fontsDirectory)] : []),
    ...(typeof ws !== "undefined" && ws.modelsDirectory
      ? [path.join(ws.modelsDirectory, "fonts")]
      : []),
  ];
  return [...new Set(dirs)];
}

/** 标准化供图条目：支持路径字符串或 `{ path, excludeBoxes?, allowBoxes? }` 规则对象。 */
function resolveDonorEntry(entry) {
  if (typeof entry === "string") return path.resolve(entry);
  return { ...entry, path: path.resolve(entry.path) };
}

/** 纯 CPU 盘点图片元数据、重复指纹、唯一总大小与分桶统计，并按需生成 1 张代表拼图。 */
export function triageSources(sources, outputDir, options = {}) {
  return pixels("triage_sources", {
    sources: sources.map((item) => ({
      path: path.resolve(item.path),
      relativePath: item.relativePath,
    })),
    outputDir: path.resolve(outputDir),
    contactSheet: options.contactSheet ?? true,
    maxTiles: options.maxTiles ?? 12,
    fontDirs: resolveFontDirs(options.fontDirs),
  });
}

/** 批量运行 PP-OCRv6-Manga，可选按 CG 竖列聚类并采样字芯色与描边色。 */
export function ocrBatch(files, output, options = {}) {
  const { device = "auto", ...rest } = options;
  return pixels(
    "ocr_batch",
    {
      files: files.map((item) => ({ ...item, path: path.resolve(item.path) })),
      output: path.resolve(output),
      ...rest,
    },
    device,
  );
}

/** 拼装高清核对拼图，统一支持局部放大、坐标网格、深浅双底色、原译并排及小按钮成对核对。 */
export function makeCropSheet(crops, output, options = {}) {
  return pixels("make_crop_sheet", {
    crops: crops.map((item) => ({
      ...item,
      path: path.resolve(item.path),
      ...(item.comparePath ? { comparePath: path.resolve(item.comparePath) } : {}),
    })),
    output: path.resolve(output),
    ...options,
    fontDirs: resolveFontDirs(options.fontDirs),
  });
}

/** 执行两阶段安全去字流水线（同批自动扣除供图文字区；纯确定性场景传 requireModels: false 可零模型运行）。 */
export function eraseBatch(jobs, options = {}) {
  const { device = "auto", cacheDir, requireModels } = options;
  return pixels(
    "erase_batch",
    {
      jobs: jobs.map((job) => ({
        ...job,
        source: path.resolve(job.source),
        output: path.resolve(job.output),
        ...(job.donors ? { donors: job.donors.map(resolveDonorEntry) } : {}),
      })),
      ...(cacheDir ? { cacheDir: path.resolve(cacheDir) } : {}),
      ...(requireModels === undefined ? {} : { requireModels }),
    },
    device,
  );
}

/** 执行 CG/UI 统一样式排版、无损内存父页叠层与格式契约保真写出。 */
export function renderStyled(jobs, options = {}) {
  const { layoutOutput, fontDirs, jpegSubsampling } = options;
  const ids = new Set(jobs.map((job) => job.id).filter(Boolean)); // 同批次按 id 引用的父页/主图不作路径解析。
  return pixels("render_styled", {
    jobs: jobs.map((job) => ({
      ...job,
      original: path.resolve(job.original),
      output: path.resolve(job.output),
      ...(job.clean ? { clean: path.resolve(job.clean) } : {}),
      ...(job.copyFrom && !ids.has(job.copyFrom) ? { copyFrom: path.resolve(job.copyFrom) } : {}),
      ...(job.compositeFrom && !ids.has(job.compositeFrom)
        ? { compositeFrom: path.resolve(job.compositeFrom) }
        : {}),
    })),
    ...(layoutOutput ? { layoutOutput: path.resolve(layoutOutput) } : {}),
    ...(jpegSubsampling ? { jpegSubsampling } : {}),
    fontDirs: resolveFontDirs(fontDirs),
  });
}

/** 对去字底图重跑 OCR 复扫残余文字与列尾残破折号。 */
export function auditResidual(pages, options = {}) {
  const { device = "auto", ...rest } = options;
  return pixels(
    "audit_residual",
    {
      pages: pages.map((p) => ({ ...p, clean: path.resolve(p.clean) })),
      ...rest,
    },
    device,
  );
}

/** 0 Token 全量成品硬门禁：原稿只读、格式/模式/chunk/GIF/Alpha、保护区锁、排版审计与对比图覆盖核验。 */
export function auditDelivery(options) {
  return pixels("audit_delivery", {
    ...options,
    indexPath: path.resolve(options.indexPath),
    outputDir: path.resolve(options.outputDir),
    ...(options.layoutPath ? { layoutPath: path.resolve(options.layoutPath) } : {}),
  });
}

/** 生成智能拼接对比图（大图按原相对路径左原右译防同名覆盖，小图保序同尺寸多拼一，深色透明切浅底）。 */
export function buildCompare(pairs, outputDir, options = {}) {
  return pixels("build_compare", {
    pairs: pairs.map((p) => ({
      ...p,
      original: path.resolve(p.original),
      translated: path.resolve(p.translated),
    })),
    outputDir: path.resolve(outputDir),
    ...options,
    fontDirs: resolveFontDirs(options.fontDirs),
  });
}
