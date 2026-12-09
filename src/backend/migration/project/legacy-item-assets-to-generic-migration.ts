import { createZipArchiveSync, ZipEntry } from "node:zlib";
import { create_item, type Item } from "../../../domain/item";
import { read_json_record, type JsonRecord, type JsonValue } from "../../../domain/json";
import type { GenericItem } from "../../../shared/generic-package";
import {
  normalize_project_asset_path,
  ProjectAssetPathIndex,
  project_asset_extension,
} from "../../../shared/project/project-asset-paths";
import { is_portable_file_name } from "../../../shared/utils/file-name";
import type { ProjectAssetRecord, ProjectDatabaseWrite } from "../../database/database-operations";
import type { ProjectOpenMigrationInput } from "../migration-types";

/**
 * 迁移背景：
 * 旧 `XLSX`、`WOLFXLSX`、`TRANS` 和 `RENPY_RPY`（早期 `.rpy` 经数据库迁移 `renpy-rpy-file-type`
 * 与新版原生 `RENPY` 游戏资产隔离后落入此处）的标准条目已保存原文和翻译进度，
 * 统一迁入 `.generic` 通用包由 Agent 承接写回。
 *
 * 生效场景：
 * 打开含上述旧格式资产或对应后缀（`.xlsx`、`.trans`、`.rpy`）的历史 `NONE` 资产时：
 * - `XLSX` / `WOLFXLSX` / `TRANS` 按单资产封存为 `.generic`（底稿为 `source.xlsx` / `source.trans`）。
 * - 全部可读的旧 `.rpy` 按工程顺序合并为单个多文件 `.generic`（底稿按原相对路径保存在 `files/`，
 *   条目带 `file` 指向底稿；单文件沿用原路径，多文件优先公共父目录，无公共目录时用 `renpy.generic`）。
 * 通用包与重排行号的条目在同一事务提交，保留条目主键，包下标与新行号对齐。
 *
 * 不处理范围：
 * 不触碰新版原生 `RENPY` 游戏资产，也不二次合并已迁入的旧单文件 `.generic`。
 * 底稿按原始字节封存、不解析原稿。原稿缺失时跳过该资产，缺失或历史偏差的定位留给写回阶段结合底稿核对。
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
  const renpy_assets: LegacyRenpySource[] = [];
  for (const asset of assets) {
    const kind = resolve_legacy_item_asset_kind(asset);
    if (kind === null) continue;
    const source = await database.read_asset_content(project_path, asset.path);
    if (source === null) continue; // 原稿暂不可用，保留快照中的资产和条目。
    if (kind === "renpy_rpy") {
      renpy_assets.push({
        asset,
        normalized_path: normalize_project_asset_path(asset.path),
        source,
      });
      continue;
    }
    writes.push(
      migrate_single_legacy_asset(
        project_path,
        kind,
        asset,
        source,
        items_by_path.get(asset.path)!,
        allocate_path,
      ),
    );
  }
  if (renpy_assets.length > 0) {
    writes.push(
      migrate_legacy_renpy_rpy_assets(project_path, renpy_assets, items_by_path, allocate_path),
    );
  }
  return writes;
}

/** 判断资产是否属于已有标准条目的旧格式资产。 */
export function is_legacy_item_asset(asset: ProjectAssetRecord): boolean {
  return resolve_legacy_item_asset_kind(asset) !== null;
}

type SingleLegacyAssetKind = "xlsx" | "trans"; // 按原资产 1:1 封存的旧格式分类。
type LegacyItemAssetKind = SingleLegacyAssetKind | "renpy_rpy"; // 打开期需转通用包的旧条目资产分类。
type LegacyRenpySource = Readonly<{
  asset: ProjectAssetRecord;
  normalized_path: string; // 预规范化路径，避免公共目录推导与成员分配重复解析。
  source: Buffer;
}>;

// 旧资产类型、历史 NONE 后缀与单文件底稿成员名映射。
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
const SINGLE_SOURCE_MEMBERS: Readonly<Record<SingleLegacyAssetKind, string>> = {
  xlsx: "source.xlsx",
  trans: "source.trans",
};
const RENPY_PACKAGE_FALLBACK_BASE_PATH = "renpy"; // 无公共父目录时多 `.rpy` 合包的默认基础名。
const RENPY_FILES_PREFIX = "files"; // 多文件 `.rpy` 通用包内的底稿根目录。
const RENPY_RPY_MIGRATION_README = `# 旧版 Ren’Py \`.rpy\` 翻译脚本迁移包

适用技能：\`renpy\`（含 \`references/rpy.md\`）、\`generic-package\`

- 底稿目录：\`files/\` 按原相对路径保存全部原始 \`.rpy\` 文件（含无待译条目的脚本）。
- 条目定位：\`items.json\` 按新行号顺序存储，\`file\` 对应 \`files/<file>\`（路径避让时另有 \`legacy_file_path\` 记录原路径）；\`renpy_rpy_ref\` 保存原 \`block\`、\`pair\` 与 \`slots\` 定位；历史字符串版条目以 \`legacy_template\` 记录原模板行；定位缺失时结合 \`legacy_row\`、原文与对应底稿复核。
- 写回约束：对齐同一工程版本的 \`items/entries.jsonl\` 与 \`generateFiles()\` 写回输入，按 \`file\` 仅修改已完成条目的目标槽位（含空译文与同文译文），未完成行保留底稿原有非空译文或原样；保留缩进、注释模板行与尾随参数；交付时按 \`files/\` 中的相对路径还原完整 \`.rpy\` 目录结构。
`;

/** 识别旧格式资产或无格式身份的历史同名后缀资产。 */
function resolve_legacy_item_asset_kind(asset: ProjectAssetRecord): LegacyItemAssetKind | null {
  const by_type = LEGACY_ASSET_KINDS[asset.file_type];
  if (by_type !== undefined) return by_type;
  if (asset.file_type !== "NONE") return null;
  return LEGACY_NONE_EXTENSIONS[project_asset_extension(asset.path).toLowerCase()] ?? null;
}

/** `XLSX` / `WOLFXLSX` / `TRANS` 按原资产 1:1 封装为 `.generic`。 */
function migrate_single_legacy_asset(
  project_path: string,
  kind: SingleLegacyAssetKind,
  asset: ProjectAssetRecord,
  source: Buffer,
  records: readonly JsonRecord[],
  allocate_path: (file_path: string) => string,
): ProjectDatabaseWrite {
  const next_path = allocate_path(asset.path);
  const generic_items: (GenericItem & JsonRecord)[] = [];
  const migrated_items = sort_asset_items(records).map(({ record, old_row }, row) => {
    const item = build_migrated_item(record, next_path, row);
    generic_items.push({
      message: item.src,
      ...(item.name_src === null ? {} : { name: item.name_src }),
      legacy_file_type: asset.file_type,
      ...build_single_legacy_item_fields(kind, record, old_row),
    });
    return item;
  });
  const bytes = create_generic_package(
    [ZipEntry.createSync(SINGLE_SOURCE_MEMBERS[kind], source, { method: "store" })],
    generic_items,
    build_single_migration_readme(kind, asset.file_type),
  );
  return (writer) => {
    writer.delete_asset_items(project_path, asset.path);
    writer.rename_asset(project_path, asset.path, next_path);
    writer.update_asset(project_path, next_path, bytes, "GENERIC");
    if (migrated_items.length > 0) writer.insert_items(project_path, migrated_items);
  };
}

/** 旧 `.rpy` 资产按工程持久化顺序合并为单个多文件 `.generic`，保留首个旧资产排序位。 */
function migrate_legacy_renpy_rpy_assets(
  project_path: string,
  sources: readonly LegacyRenpySource[],
  items_by_path: ReadonlyMap<string, readonly JsonRecord[]>,
  allocate_path: (file_path: string) => string,
): ProjectDatabaseWrite {
  const next_path = allocate_path(resolve_renpy_package_base_path(sources));
  const member_paths = new ProjectAssetPathIndex();
  const source_entries: ZipEntry[] = [];
  const generic_items: (GenericItem & JsonRecord)[] = [];
  const migrated_items: Item[] = [];
  for (const { asset, normalized_path, source } of sources) {
    const member_file = allocate_package_member_path(member_paths, normalized_path);
    const renamed = member_file !== normalized_path;
    source_entries.push(
      ZipEntry.createSync(`${RENPY_FILES_PREFIX}/${member_file}`, source, { method: "store" }),
    );
    for (const { record, old_row } of sort_asset_items(items_by_path.get(asset.path)!)) {
      const item = build_migrated_item(record, next_path, migrated_items.length);
      migrated_items.push(item);
      generic_items.push({
        message: item.src,
        ...(item.name_src === null ? {} : { name: item.name_src }),
        file: member_file,
        ...(renamed ? { legacy_file_path: asset.path } : {}),
        legacy_file_type: asset.file_type,
        ...build_renpy_rpy_item_fields(record, old_row),
      });
    }
  }
  const bytes = create_generic_package(source_entries, generic_items, RENPY_RPY_MIGRATION_README);
  const [first, ...rest] = sources;
  return (writer) => {
    // 复用首个旧资产承接合并包，保留其排序位，并在同一事务删除其余已合并资产。
    writer.delete_asset_items(project_path, first!.asset.path);
    for (const { asset } of rest) writer.delete_asset(project_path, asset.path);
    writer.rename_asset(project_path, first!.asset.path, next_path);
    writer.update_asset(project_path, next_path, bytes, "GENERIC");
    if (migrated_items.length > 0) writer.insert_items(project_path, migrated_items);
  };
}

/** 单 `.rpy` 沿用原路径；多 `.rpy` 有公共父目录时用公共父目录，否则回退为 `renpy`。 */
function resolve_renpy_package_base_path(sources: readonly LegacyRenpySource[]): string {
  if (sources.length === 1) return sources[0]!.asset.path;
  let common = sources[0]!.normalized_path.split("/").slice(0, -1);
  for (let index = 1; index < sources.length && common.length > 0; index++) {
    const directories = sources[index]!.normalized_path.split("/").slice(0, -1);
    let shared = 0;
    while (
      shared < common.length &&
      shared < directories.length &&
      common[shared]!.toLowerCase() === directories[shared]!.toLowerCase()
    ) {
      shared++;
    }
    common = common.slice(0, shared);
  }
  return common.length > 0 ? common.join("/") : RENPY_PACKAGE_FALLBACK_BASE_PATH;
}

/** 清洗不可移植路径并避让大小写冲突，保证包内成员满足 ZIP 校验且工作区可展开。 */
function allocate_package_member_path(paths: ProjectAssetPathIndex, file_path: string): string {
  const parts = file_path.split("/").map(sanitize_package_member_segment);
  const names = [...parts];
  const suffixes = new Map<number, number>();
  for (;;) {
    const candidate = names.join("/");
    const conflict = paths.find_conflict(candidate);
    if (conflict === null) {
      paths.add(candidate);
      return candidate;
    }
    const index = conflict.split("/").length - 1;
    const suffix = (suffixes.get(index) ?? 1) + 1;
    suffixes.set(index, suffix);
    const segment = parts[index]!;
    if (index === parts.length - 1) {
      const extension = project_asset_extension(segment);
      const stem = extension ? segment.slice(0, -extension.length) : segment;
      names[index] = `${stem}_${suffix}${extension}`;
    } else {
      names[index] = `${segment}_${suffix}`;
    }
  }
}

/** 仅对不满足跨平台 ZIP 成员规则的路径段做最小清洗，合法路径原样保留。 */
function sanitize_package_member_segment(segment: string): string {
  if (is_portable_file_name(segment)) return segment;
  const cleaned = segment.replace(/[\\/:<>"|?*\p{Cc}]/gu, "_").replace(/[. ]+$/u, "");
  if (cleaned === "") return "_";
  return is_portable_file_name(cleaned) ? cleaned : `_${cleaned}`;
}

/** 打包底稿、条目索引与迁移说明；资产写入时已有 Zstd 压缩，ZIP 只存储成员。 */
function create_generic_package(
  source_entries: readonly ZipEntry[],
  generic_items: readonly (GenericItem & JsonRecord)[],
  readme: string,
): Buffer {
  return Buffer.concat([
    ...createZipArchiveSync([
      ...source_entries,
      ZipEntry.createSync("items.json", Buffer.from(JSON.stringify(generic_items)), {
        method: "store",
      }),
      ZipEntry.createSync("README.md", Buffer.from(readme), { method: "store" }),
    ]),
  ]);
}

/** 数据库已按主键读取条目，稳定排序保留同一旧行内的主键顺序。 */
function sort_asset_items(records: readonly JsonRecord[]) {
  return records
    .map((record) => {
      const row = record["row"];
      return { record, old_row: typeof row === "number" && Number.isInteger(row) ? row : null };
    })
    .sort((left, right) => (left.old_row ?? Infinity) - (right.old_row ?? Infinity));
}

/** 迁入通用包后统一清空旧私有 `extra_field` 与 `tag`，保留条目主键和翻译进度。 */
function build_migrated_item(record: JsonRecord, file_path: string, row: number): Item {
  return create_item({
    ...record,
    file_type: "GENERIC",
    file_path,
    row,
    extra_field: "",
    tag: "",
  });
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

/** 构造单文件旧格式写入 `items.json` 的私有定位字段。 */
function build_single_legacy_item_fields(
  kind: SingleLegacyAssetKind,
  record: JsonRecord,
  old_row: number | null,
): JsonRecord {
  if (kind === "xlsx") return { sheet_row: old_row };
  return {
    trans_ref: read_trans_ref(record["extra_field"]),
    tag: typeof record["tag"] === "string" ? record["tag"] : "",
    legacy_row: old_row,
  };
}

/** 构造旧 `.rpy` 条目写入 `items.json` 的私有定位字段。 */
function build_renpy_rpy_item_fields(record: JsonRecord, old_row: number | null): JsonRecord {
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

/** 生成单文件旧迁移包的定位与写回说明，供重置会话或换机后独立恢复。 */
function build_single_migration_readme(kind: SingleLegacyAssetKind, file_type: string): string {
  if (kind === "trans") {
    return `# 旧版 Translator++ 迁移包

适用技能：\`translatorpp\`、\`generic-package\`

- 底稿成员：\`source.trans\`（原资产类型：\`${file_type}\`）。
- 条目定位：\`items.json\` 按新行号顺序存储，\`trans_ref\` 对应 \`project.files[file_key].data[row_index]\`；\`trans_ref\` 为 \`null\` 时结合 \`tag\`、\`legacy_row\` 与底稿复核。
- 列与标签：\`project.indexOriginal\` 与 \`project.indexTranslation\` 缺省为 \`0\`、\`1\`；历史 \`aqua\` 标签留在底稿中供核对。
- 写回约束：对齐同一工程版本的 \`items/entries.jsonl\` 与 \`generateFiles()\` 写回输入，仅修改已完成行的目标列（含空译文与同文译文），保留未完成行及 \`tags\`、\`parameters\` 等旁路数据；交付时恢复 \`.trans\` 后缀。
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
