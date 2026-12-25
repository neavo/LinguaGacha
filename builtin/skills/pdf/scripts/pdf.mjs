import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export {
  planTranslate,
  planReview,
  loadBatch,
  writeBatch,
  mergeResults,
  applyPageConfigs,
} from "./workflow.mjs";

const PACKAGE_SCRIPTS = ["writeback.mjs", "document.mjs", "markdown.mjs", "print.css"]; // 随 `.generic` 封包的最小写回文件集（不含工作流编排脚本）。
export const NPM_DEPENDENCIES = Object.freeze([
  // 随包记录并在共享 npm 环境精确安装的依赖清单。
  "mupdf@1.28.6",
  "remark-rehype@11.1.2",
  "remark-parse@11.0.0",
  "remark-gfm@4.0.1",
  "unified@11.0.5",
  "rehype-stringify@10.0.1",
  "katex@0.19.1", // 前端和 PDF 的公式样式须与 `@streamdown/math` 实际加载的 KaTeX 渲染器同版。
  "entities@9.0.0",
  "unist-util-visit@5.2.0",
  "remark-github-blockquote-alert@2.1.1",
  "@streamdown/cjk@1.0.7",
  "@streamdown/math@1.1.0",
]);

/** 调查原稿页序、尺寸和内嵌文字，摘要供区域引用使用。 */
export async function inspect(source) {
  const { read_pdf_document } = await import("./document.mjs");
  return read_pdf_document(await readFile(source));
}

/** 使用原稿的一基页码和旋转后坐标输出单页 PNG；传入 `outFile` 时自动写盘并返回 `{ path, bytes }`。 */
export async function renderPage(source, request, outFile) {
  const { render_pdf_page } = await import("./document.mjs");
  const png = render_pdf_page(await readFile(source), request);
  if (outFile !== undefined) {
    if (typeof outFile !== "string" || !outFile.trim())
      throw new Error("PDF renderPage outFile must be a non-empty path string.");
    const target = path.resolve(outFile);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, png);
    return { path: target, bytes: png.length };
  }
  return png;
}

/** 读取并解析一次原稿，批量输出多页或裁剪区域 PNG。 */
export async function renderPages(source, requests) {
  const { render_pdf_pages } = await import("./document.mjs");
  return render_pdf_pages(await readFile(source), requests);
}

/** 读取一次原稿，封包和提取共用这份字节。 */
export async function prepareAndPack(source, output) {
  const { read_pdf_document } = await import("./document.mjs");
  const bytes = await readFile(source);
  const document = read_pdf_document(bytes);
  return pack_document(bytes, document, path.basename(source), output);
}

/** 页码使同文页面在更换底稿时仍能分别继承译稿。 */
function source_message(page, text, duplicated) {
  if (!text) return `[PAGE ${page} - NO TEXT]`;
  return duplicated ? `[PAGE ${page} - DUPLICATED PAGE]\n${text}` : text;
}

/** 只封存原稿、定位和历史处置的附注。旧译稿在替换后经条目接口回填。 */
async function pack_document(bytes, document, original_file_name, output, old_pages = []) {
  const { pack } = await import("@lg/generic");
  const counts = new Map(); // 统计非空页面正文频次，识别需加防冲突前缀的重复页。
  for (const { text } of document.pages) {
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const items = document.pages.map(({ text, ...page }, index) => {
    const old = old_pages[index];
    return {
      ...page,
      message: source_message(page.page, text, (counts.get(text) ?? 0) > 1),
      omit: old?.translation?.kind === "omit",
      background: old?.translation?.background ?? null,
      notes: old?.notes ?? "",
    };
  });
  const metadata = {
    // 写入 `pdf.json` 的原稿身份与依赖声明。
    digest: document.digest,
    original_file_name,
    npm_dependencies: NPM_DEPENDENCIES,
  };
  output = path.resolve(output);
  await mkdir(path.dirname(output), { recursive: true });
  const directory = await mkdtemp(path.join(path.dirname(output), ".pdf-package-")); // 临时装包目录，封包后清理。
  try {
    await writeFile(path.join(directory, "source.pdf"), bytes);
    await writeFile(path.join(directory, "items.json"), JSON.stringify(items));
    await writeFile(path.join(directory, "pdf.json"), JSON.stringify(metadata));
    await writeFile(
      path.join(directory, "README.md"),
      "# PDF 通用包\n\n技能：`pdf`、`generic-package`\n\n写回入口：`writeback.mjs`\n\nnpm 依赖版本见 `pdf.json`。\n",
    );
    for (const name of PACKAGE_SCRIPTS)
      await copyFile(new URL(name, import.meta.url), path.join(directory, name));
    return { ...(await pack(directory, output)), pages: items.length, digest: document.digest };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 在替换资产前将恢复资料另存到工作目录，待替换后的条目指纹可用再回填。 */
export async function migrateLegacy({ directory, output, recoveryPath }) {
  const { read_pdf_document } = await import("./document.mjs");
  const bytes = await readFile(path.join(directory, "source.pdf"));
  const raw = await readFile(path.join(directory, "legacy-pdf.json"), "utf8");
  const legacy = JSON.parse(raw);
  if (typeof legacy?.original_file_path !== "string" || !Array.isArray(legacy?.pages))
    throw new Error("Invalid legacy PDF archive.");
  const document = read_pdf_document(bytes);
  const unresolved = []; // 阻断自动迁移的校验异常项列表。
  if (legacy.digest !== document.digest) unresolved.push("digest");
  if (
    legacy.pages.length !== document.pages.length ||
    legacy.pages.some((page, index) => page.page !== index + 1)
  )
    unresolved.push("page_order");
  if (legacy.raw_pages?.length) unresolved.push("raw_pages");
  if (
    legacy.pages.some(
      ({ translation }) =>
        translation !== null &&
        (translation?.kind === "translate"
          ? typeof translation.markdown !== "string"
          : translation?.kind !== "keep" && translation?.kind !== "omit"),
    )
  )
    unresolved.push("disposition");
  if (unresolved.length) return { unresolved };

  await writeFile(recoveryPath, raw, { flag: "wx" });
  const packed = await pack_document(
    bytes,
    document,
    path.basename(legacy.original_file_path),
    output,
    legacy.pages,
  );
  return { ...packed, recoveryPath: path.resolve(recoveryPath) };
}

/** 快照必须来自成功替换后的工程。只回填未处理条目，并允许重试已应用的更新。 */
export async function legacyItemUpdates({ recoveryPath, itemsPath, filePath }) {
  const legacy = JSON.parse(await readFile(recoveryPath, "utf8"));
  const entries = (await readFile(itemsPath, "utf8"))
    .split(/\r?\n/u)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((item) => item.file_path === filePath);
  const by_row = new Map(entries.map((item) => [item.row_number, item])); // 按 0 基行号索引替换后的工程条目。
  if (!Array.isArray(legacy?.pages) || by_row.size !== legacy.pages.length)
    throw new Error("Legacy PDF and current item snapshot do not match.");
  return legacy.pages.flatMap(({ page, translation }) => {
    const item = by_row.get(page - 1);
    if (!item) throw new Error(`PDF page ${page} has no matching current item.`);
    if (translation === null) return [];
    const { item_id, fp } = item;
    const { kind } = translation;
    const update =
      kind === "translate"
        ? { item_id, fp, status: "PROCESSED", dst: translation.markdown }
        : { item_id, fp, status: "EXCLUDED" };
    if (item.status === update.status && (kind !== "translate" || item.dst === update.dst))
      return [];
    if (item.status === "PROCESSED" || item.status === "EXCLUDED" || item.dst)
      throw new Error(`PDF page ${page} already has a different disposition.`);
    return [update];
  });
}
