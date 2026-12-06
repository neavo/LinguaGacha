import { createZipArchiveSync, ZipEntry } from "node:zlib";
import { create_item } from "../../../domain/item";
import { read_json_record, type JsonRecord, type JsonValue } from "../../../domain/json";
import type { GenericItem } from "../../../shared/generic-package";
import { project_asset_extension } from "../../../shared/project/project-asset-paths";
import type { ProjectAssetRecord, ProjectDatabaseWrite } from "../../database/database-operations";
import type { ProjectOpenMigrationInput } from "../migration-types";

/**
 * 迁移背景：
 * 旧 `XLSX`、`WOLFXLSX`、`TRANS` 和 `RENPY_RPY`（早期单文件 `.rpy` 经数据库迁移
 * `renpy-rpy-file-type` 与新版原生 `RENPY` 游戏资产隔离后落入此处）的标准条目已保存原文和翻译进度，
 * 统一迁入 `.generic` 通用包由 Agent 承接写回。
 *
 * 生效场景：
 * 打开含上述旧格式资产或对应后缀（`.xlsx`、`.trans`、`.rpy`）的历史 `NONE` 资产时，
 * 封存原始底稿、定位说明与精简旧定位（旧 `.rpy` 结构化 `extra_field.renpy_rpy` 剥离内部版本与校验摘要后
 * 存为 `renpy_rpy_ref`，远古字符串 `extra_field` 存为 `legacy_template`）。
 * 通用包与重排行号的条目在同一事务提交，保留条目主键，包下标与新行号对齐。
 *
 * 不处理范围：
 * 不触碰新版原生 `RENPY` 游戏资产。底稿按原始字节封存、不解析原稿。
 * 原稿缺失时跳过该资产，缺失或历史偏差（如旧版槽位偏移）的定位留给写回阶段结合底稿核对。
 */
export async function legacy_item_assets_to_generic_migration(
  { database, project_path }: ProjectOpenMigrationInput,
  assets: readonly ProjectAssetRecord[],
  items: readonly JsonRecord[],
  allocate_path: (file_path: string) => string,
): Promise<ProjectDatabaseWrite[]> {
  if (assets.length === 0) return [];
  const items_by_path = new Map(assets.map((asset) => [asset.path, [] as JsonRecord[]]));
  for (const record of items) {
    const file_path = record["file_path"];
    if (typeof file_path === "string") items_by_path.get(file_path)?.push(record);
  }
  const writes: ProjectDatabaseWrite[] = [];
  for (const asset of assets) {
    const kind = resolve_legacy_item_asset_kind(asset);
    if (kind === null) continue;
    const source = await database.read_asset_content(project_path, asset.path);
    if (source === null) continue; // 原稿暂不可用，保留快照中的资产和条目。

    const next_path = allocate_path(asset.path);
    const records = items_by_path.get(asset.path)!.map((record) => {
      const row = record["row"];
      return { record, old_row: typeof row === "number" && Number.isInteger(row) ? row : null };
    });
    // 数据库已按主键读取条目。稳定排序保留同一旧行内的主键顺序。
    records.sort((left, right) => (left.old_row ?? Infinity) - (right.old_row ?? Infinity));
    const generic_items: (GenericItem & JsonRecord)[] = [];
    const migrated_items = records.map(({ record, old_row }, row) => {
      const item = create_item({
        ...record,
        file_type: "GENERIC",
        file_path: next_path,
        row,
        extra_field: "",
        tag: "",
      });
      generic_items.push({
        message: item.src,
        ...(item.name_src === null ? {} : { name: item.name_src }),
        legacy_file_type: asset.file_type,
        ...build_legacy_item_fields(kind, record, old_row),
      });
      return item;
    });
    const entries = [
      ZipEntry.createSync(SOURCE_MEMBERS[kind], source, { method: "store" }),
      ZipEntry.createSync("items.json", Buffer.from(JSON.stringify(generic_items)), {
        method: "store",
      }),
      ZipEntry.createSync("README.md", Buffer.from(build_migration_readme(kind, asset.file_type)), {
        method: "store",
      }),
    ];
    // 资产写入时已有 Zstd 压缩，ZIP 只存储成员。
    const bytes = Buffer.concat([...createZipArchiveSync(entries)]);
    writes.push((writer) => {
      writer.delete_asset_items(project_path, asset.path);
      writer.rename_asset(project_path, asset.path, next_path);
      writer.update_asset(project_path, next_path, bytes, "GENERIC");
      if (migrated_items.length > 0) writer.insert_items(project_path, migrated_items);
    });
  }
  return writes;
}

/** 判断资产是否属于已有标准条目的旧格式资产。 */
export function is_legacy_item_asset(asset: ProjectAssetRecord): boolean {
  return resolve_legacy_item_asset_kind(asset) !== null;
}

type LegacyItemAssetKind = "xlsx" | "trans" | "renpy_rpy";

// 旧资产类型、历史 NONE 后缀与通用包底稿成员名映射。
const LEGACY_ASSET_KINDS: Readonly<Record<string, LegacyItemAssetKind>> = {
  XLSX: "xlsx",
  WOLFXLSX: "xlsx",
  TRANS: "trans",
  RENPY_RPY: "renpy_rpy",
};
const LEGACY_NONE_EXTENSIONS: Readonly<Record<string, LegacyItemAssetKind>> = {
  ".xlsx": "xlsx",
  ".trans": "trans",
  ".rpy": "renpy_rpy",
};
const SOURCE_MEMBERS: Readonly<Record<LegacyItemAssetKind, string>> = {
  xlsx: "source.xlsx",
  trans: "source.trans",
  renpy_rpy: "source.rpy",
};

/** 识别旧格式资产或无格式身份的历史同名后缀资产。 */
function resolve_legacy_item_asset_kind(asset: ProjectAssetRecord): LegacyItemAssetKind | null {
  const by_type = LEGACY_ASSET_KINDS[asset.file_type];
  if (by_type !== undefined) return by_type;
  if (asset.file_type !== "NONE") return null;
  return LEGACY_NONE_EXTENSIONS[project_asset_extension(asset.path).toLowerCase()] ?? null;
}

/** 只保存可用的文件内定位，缺失时留给写回阶段核对底稿。 */
function read_trans_ref(extra_field: JsonValue | undefined): JsonRecord | null {
  const ref = read_json_record(read_json_record(extra_field)["trans_ref"]);
  const { file_key, row_index } = ref;
  return typeof file_key === "string" &&
    typeof row_index === "number" &&
    Number.isInteger(row_index) &&
    row_index >= 0
    ? { file_key, row_index }
    : null;
}

/** 提取旧 `.rpy` 结构化定位，剥离旧解析器内部版本与校验摘要。 */
function read_renpy_rpy_ref(extra_field: JsonValue | undefined): JsonRecord | null {
  const { block, pair, slots } = read_json_record(read_json_record(extra_field)["renpy_rpy"]);
  const ref: JsonRecord = {
    ...(block !== undefined ? { block } : {}),
    ...(pair !== undefined ? { pair } : {}),
    ...(slots !== undefined ? { slots } : {}),
  };
  return Object.keys(ref).length > 0 ? ref : null;
}

/** 构造不同旧格式写入 `items.json` 的私有定位字段。 */
function build_legacy_item_fields(
  kind: LegacyItemAssetKind,
  record: JsonRecord,
  old_row: number | null,
): JsonRecord {
  if (kind === "xlsx") return { sheet_row: old_row };
  if (kind === "trans") {
    return {
      trans_ref: read_trans_ref(record["extra_field"]),
      tag: typeof record["tag"] === "string" ? record["tag"] : "",
      legacy_row: old_row,
    };
  }
  const extra_field = record["extra_field"];
  const renpy_rpy_ref = read_renpy_rpy_ref(extra_field);
  const legacy_template =
    renpy_rpy_ref === null && typeof extra_field === "string" && extra_field.trim() !== ""
      ? extra_field
      : undefined;
  return {
    renpy_rpy_ref,
    ...(legacy_template === undefined ? {} : { legacy_template }),
    legacy_row: old_row,
  };
}

/** 生成旧迁移包的定位与写回说明，供重置会话或换机后独立恢复。 */
function build_migration_readme(kind: LegacyItemAssetKind, file_type: string): string {
  if (kind === "trans") {
    return `# 旧版 Translator++ 迁移包

适用技能：\`translatorpp\`、\`generic-package\`

- 底稿成员：\`source.trans\`（原资产类型：\`${file_type}\`）。
- 条目定位：\`items.json\` 按新行号顺序存储，\`trans_ref\` 对应 \`project.files[file_key].data[row_index]\`；\`trans_ref\` 为 \`null\` 时结合 \`tag\`、\`legacy_row\` 与底稿复核。
- 列与标签：\`project.indexOriginal\` 与 \`project.indexTranslation\` 缺省为 \`0\`、\`1\`；历史 \`aqua\` 标签留在底稿中供核对。
- 写回约束：对齐同一工程版本的 \`items/entries.jsonl\` 与 \`generateFiles()\` 写回输入，仅修改已完成行的目标列（含空译文与同文译文），保留未完成行及 \`tags\`、\`parameters\` 等旁路数据；交付时恢复 \`.trans\` 后缀。
`;
  }
  if (kind === "renpy_rpy") {
    return `# 旧版 Ren’Py \`.rpy\` 翻译脚本迁移包

适用技能：\`renpy\`（含 \`references/rpy.md\`）、\`generic-package\`

- 底稿成员：\`source.rpy\`（原资产类型：\`${file_type}\`）。
- 条目定位：\`items.json\` 按新行号顺序存储，\`renpy_rpy_ref\` 保存原 \`block\`、\`pair\` 与 \`slots\` 定位；历史字符串版条目以 \`legacy_template\` 记录原模板行；两者缺失时结合 \`legacy_row\`、原文与底稿复核。
- 写回约束：对齐同一工程版本的 \`items/entries.jsonl\` 与 \`generateFiles()\` 写回输入，仅修改已完成条目的目标槽位（含空译文与同文译文），未完成行保留底稿原有非空译文或原样；保留缩进、注释模板行与尾随参数；交付时恢复 \`.rpy\` 后缀。
`;
  }
  const layout =
    file_type === "WOLFXLSX"
      ? "默认首表 F 列为原文、G 列为译文；首行含 `code`、`flag`、`type`、`info`，原文单元格索引色 `9` 标记待译资格。"
      : file_type === "XLSX"
        ? "默认首表 A 列为原文、B 列为译文。"
        : "历史类型为 `NONE`，写回前需按底稿调查工作表与列布局。";
  return `# 旧版原生工作簿迁移包

适用技能：\`xlsx\`、\`generic-package\`

- 底稿成员：\`source.xlsx\`（原资产类型：\`${file_type}\`）。
- 列布局：${layout}
- 条目定位：\`items.json\` 按新行号顺序存储，\`sheet_row\` 为从 1 开始的工作表行号，\`legacy_file_type\` 记录原资产类型。
- 写回约束：对齐同一工程版本的 \`items/entries.jsonl\` 与 \`generateFiles()\` 写回输入，仅修改已完成行的目标单元格（含空译文与同文译文），保留未完成行的原值与样式；以 \`=\` 开头的普通译文按文本写入；交付时恢复 \`.xlsx\` 后缀。
`;
}
