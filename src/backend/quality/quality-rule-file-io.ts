import type { Cell, SheetData } from "write-excel-file/node";

import { is_json_record, read_json_string, type JsonRecord } from "../../domain/json";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import { JsonTool } from "../../shared/utils/json-tool";

type QualityRuleFileEntry = JsonRecord;

const RULE_COLUMNS = ["src", "dst", "info", "regex", "case_sensitive"] as const;
const RULE_COLUMN_WIDTH = 24;
const RULE_FONT_SIZE = 10;

/**
 * 读取外部规则文件，字段校验由具体规则负责。
 */
export async function load_quality_rule_entries_from_file(
  file_path: string,
  native_fs: NativeFs = default_native_fs,
): Promise<unknown[]> {
  if (file_path === "") {
    return [];
  }
  const lower_path = file_path.toLowerCase();
  if (lower_path.endsWith(".json")) {
    return load_quality_rule_entries_from_json(file_path, native_fs);
  }
  if (lower_path.endsWith(".xlsx")) {
    return load_quality_rule_entries_from_xlsx(file_path, native_fs);
  }
  return [];
}

/** 单独导出 JSON 和同时生成 Excel 时共用同一份外部字段。 */
export function encode_quality_rule_entries(entries: readonly QualityRuleFileEntry[]) {
  const rows = entries.map(normalize_external_rule);
  return { rows, json: JsonTool.stringifyStrict(rows, { indent: 4 }) };
}

/**
 * 从同一份规则快照导出 JSON 和 Excel。两种格式均编码成功后才开始覆盖目标文件。
 */
export async function export_quality_rule_entries_to_files(
  base_path: string,
  entries: QualityRuleFileEntry[],
  native_fs: NativeFs = default_native_fs,
): Promise<void> {
  const { rows, json } = encode_quality_rule_entries(entries);
  const xlsx_rows: SheetData = [
    RULE_COLUMNS.map((label) => create_rule_cell(label)),
    ...rows.map((entry) =>
      RULE_COLUMNS.map((key) => create_rule_cell(entry[key] as string | boolean)),
    ),
  ];
  const { default: writeExcelFile } = await import("write-excel-file/node");
  const xlsx_bytes = await writeExcelFile(
    xlsx_rows,
    {
      sheet: "rules",
      columns: RULE_COLUMNS.map(() => ({ width: RULE_COLUMN_WIDTH })),
    },
    { fontSize: RULE_FONT_SIZE },
  ).toBuffer();
  native_fs.write_file_sync(base_path + ".json", json);
  native_fs.write_file_sync(`${base_path}.xlsx`, xlsx_bytes);
}

/** 统一规则单元格的可读样式。 */
function create_rule_cell(value: string | boolean): Cell {
  return {
    value,
    align: "left",
    alignVertical: "center",
    wrap: true,
  };
}

/**
 * JSON 导入兼容规则数组和键值对象两种外部格式。
 */
async function load_quality_rule_entries_from_json(
  file_path: string,
  native_fs: NativeFs,
): Promise<unknown[]> {
  const data = await JsonTool.repairParse(native_fs.read_file(file_path));
  const result: unknown[] = [];
  if (Array.isArray(data)) {
    for (const item of data) {
      if (!is_json_record(item)) {
        result.push(item);
        continue;
      }
      result.push(project_external_rule_fields(item));
    }
  } else if (is_json_record(data)) {
    for (const [src, dst] of Object.entries(data)) {
      push_normalized_rule(result, {
        src,
        dst: read_json_string(dst),
        info: "",
        regex: false,
        case_sensitive: false,
      });
    }
  }
  return result;
}

/**
 * Excel 导入读取前五列，列顺序与导出文件保持一致。
 */
async function load_quality_rule_entries_from_xlsx(
  file_path: string,
  native_fs: NativeFs,
): Promise<QualityRuleFileEntry[]> {
  const { readSheet } = await import("read-excel-file/node");
  const rows = await readSheet(native_fs.read_file(file_path));
  const result: QualityRuleFileEntry[] = [];
  for (const row of rows) {
    const [src = "", dst = "", info = "", regex = "", case_sensitive = ""] = Array.from(
      { length: RULE_COLUMNS.length },
      (_, index) => String(row[index] ?? "").trim(),
    );
    if (src === "" || (src === "src" && dst === "dst")) continue;
    push_normalized_rule(result, {
      src,
      dst,
      info,
      regex: regex.toLowerCase() === "true",
      case_sensitive: case_sensitive.toLowerCase() === "true",
    });
  }
  return result;
}

/**
 * 外部规则文件只承载用户可维护字段，内部行身份由页面和统计链路自行补齐。
 */
function push_normalized_rule(result: unknown[], entry: QualityRuleFileEntry): void {
  const normalized = normalize_external_rule(entry);
  if (normalized["src"] !== "") {
    result.push(normalized);
  }
}

/** JSON 数组只投影外部可维护字段，字段值留给具体规则边界校验。 */
function project_external_rule_fields(entry: QualityRuleFileEntry): QualityRuleFileEntry {
  const result: QualityRuleFileEntry = {};
  for (const key of RULE_COLUMNS) {
    if (Object.hasOwn(entry, key)) {
      result[key] = entry[key]!; // 自有 JSON 字段的值不会是 undefined。
    }
  }
  return result;
}

/** 导出只保留规则的可编辑字段，并补齐空值。 */
function normalize_external_rule(entry: QualityRuleFileEntry): QualityRuleFileEntry {
  return {
    src: read_json_string(entry["src"]).trim(),
    dst: read_json_string(entry["dst"]).trim(),
    info: read_json_string(entry["info"]).trim(),
    regex: Boolean(entry["regex"] ?? false),
    case_sensitive: Boolean(entry["case_sensitive"] ?? false),
  };
}
