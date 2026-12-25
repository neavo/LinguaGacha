import { readFile } from "node:fs/promises";
import path from "node:path";
import { validate_pdf_page_markdown } from "./markdown.mjs";

const PLACEHOLDER_PATTERN = /\[PAGE \d+ - (?:NO TEXT|DUPLICATED PAGE)\]/u; // 导入防冲突占位标记，严禁进入译稿 `dst`。

/** 判断值是否为非空白字符串。 */
export const is_non_empty = (value) => typeof value === "string" && value.trim() !== "";

/** 提取标准错误文本。 */
export const err_msg = (error) => (error instanceof Error ? error.message : String(error));

/** 按 `(file_path, row_number)` 索引工程条目，PDF 严格满足 `row_number === page - 1`。 */
export function index_project_items(items, assets) {
  if (!Array.isArray(items))
    throw new Error("Expected project items array from ws.readDataset('items').");
  const index = new Map(); // `file_path\0row_number -> item`，供批量译稿与复核按页绑定 `item_id`/`fp`。
  for (const item of items) {
    if (assets.has(item?.file_path) && Number.isInteger(item.row_number)) {
      index.set(`${item.file_path}\0${item.row_number}`, item);
    }
  }
  return index;
}

/** 读取源包元数据（`pdf.json` 与 `items.json`），供批量翻译、视觉复核与改包共用。 */
export async function read_package_meta(assetPath, sourceDir) {
  const dir = path.resolve(sourceDir ?? path.join("sources", assetPath)); // 源包展开目录绝对路径。
  const [metaRaw, itemsRaw] = await Promise.all([
    readFile(path.join(dir, "pdf.json"), "utf8"),
    readFile(path.join(dir, "items.json"), "utf8"),
  ]);
  const meta = JSON.parse(metaRaw); // 包级原稿摘要与依赖声明。
  const records = JSON.parse(itemsRaw); // 包内按原页序排列的页面元数据列表。
  if (!is_non_empty(meta?.digest) || !Array.isArray(records) || !records.length) {
    throw new Error(`Invalid PDF generic package: ${dir}`);
  }
  const pageBounds = Object.fromEntries(
    records.map((record) => [record.page, { width: record.width, height: record.height }]),
  ); // `page -> { width, height }`，用于坐标越界校验。
  return {
    asset_path: assetPath,
    source_dir: dir,
    source_pdf: path.join(dir, "source.pdf"),
    digest: meta.digest,
    totalPages: records.length,
    pageBounds,
    records,
  };
}

/** 校验非空译稿 Markdown 合法性，并拦截误抄防冲突占位标识。 */
export function validate_dst_markdown(dst, page, asset) {
  if (PLACEHOLDER_PATTERN.test(dst)) {
    throw new Error(
      `PDF page ${page}: dst must not contain placeholder marker ([PAGE N - NO TEXT] or [PAGE N - DUPLICATED PAGE]).`,
    );
  }
  return validate_pdf_page_markdown(dst, {
    page,
    digest: asset.digest,
    pageBounds: asset.pageBounds,
  });
}
