import { AppError } from "../error";
import { is_portable_relative_path } from "../utils/file-name";

/** 游戏资产类型和后缀共用目录，来源命名与输出校验使用同一身份。 */
export const GAME_ASSET_EXTENSIONS = Object.freeze({
  RENPY: ".renpy",
  GODOT: ".godot",
  RPGMAKER_MV_MZ: ".rpgmaker",
  RPGMAKER_RGSS: ".rpgmaker",
  WOLFRPG: ".wolfrpg",
  TYRANO: ".tyrano",
});
export type GameFileType = keyof typeof GAME_ASSET_EXTENSIONS;

/** 游戏资产使用独占的译文输出目录，由资产类型判断。 */
export function is_game_file_type(type: string | undefined): type is GameFileType {
  return type !== undefined && Object.hasOwn(GAME_ASSET_EXTENSIONS, type);
}

/** 从规范资产路径取最后一个扩展名。名称首位的点不作为扩展名分隔符。 */
export function project_asset_extension(file: string): string {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index) : "";
}

/** 资产身份按原稿投影的目录语义比较，保留名称中的空格。 */
export function normalize_project_asset_path(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  if (
    /^(?:\/|[a-z]:)/iu.test(normalized) ||
    normalized.includes("\0") ||
    parts.length === 0 ||
    parts.some((part) => part === "." || part === "..")
  ) {
    throw new AppError("request.validation_failed", {
      message: `Invalid project file path "${value}": use a non-empty relative path without null characters, "." or ".." segments.`,
      diagnostic_context: { reason: "invalid_asset_path", path: value },
    });
  }
  return parts.join("/");
}

/** 逐项校验归档成员和已确定的文件路径。 */
export class ProjectAssetPathIndex {
  private readonly files = new Set<string>(); // 文件身份采用正斜线与小写。
  private readonly directories = new Set<string>(); // 文件祖先也占用名称，供双向冲突查询。

  public constructor(existing: Iterable<string> = []) {
    // 已存在的路径只用于查询占用，允许为旧工程索引历史重叠。
    for (const file of existing) this.index(normalize_project_asset_path(file).toLowerCase());
  }

  /** 给逐项分配的调用方返回实际被占用的路径点。 */
  public find_conflict(value: string): string | null {
    return this.find_key_conflict(normalize_project_asset_path(value).toLowerCase());
  }

  /** 正式集合拒绝重名及文件与目录重叠，避免投影时才发现无法写出。 */
  public add(value: string): void {
    const key = normalize_project_asset_path(value).toLowerCase();
    const conflict = this.find_key_conflict(key);
    if (conflict !== null)
      throw new AppError("request.validation_failed", {
        message: `"${value}" conflicts with an existing file or directory at "${conflict}".`,
        diagnostic_context: { reason: "asset_path_conflict", path: value, conflict },
      });
    this.index(key);
  }

  /** 文件可与已有文件同点冲突，也可与已有文件互为祖先。 */
  private find_key_conflict(key: string): string | null {
    if (this.files.has(key) || this.directories.has(key)) return key;
    for (let end = key.indexOf("/"); end >= 0; end = key.indexOf("/", end + 1)) {
      const parent = key.slice(0, end);
      if (this.files.has(parent)) return parent;
    }
    return null;
  }

  /** 一次写入文件和各级祖先，后续查询可直接识别占用。 */
  private index(key: string): void {
    this.files.add(key);
    for (let end = key.indexOf("/"); end >= 0; end = key.indexOf("/", end + 1))
      this.directories.add(key.slice(0, end));
  }
}

/** 译文输出位置：游戏移除最后一个合法资产后缀作为独占目录，其余格式保留资产路径。 */
export function source_file_output_path(file: string, file_type?: string): string {
  return output_path_for_asset(normalize_project_asset_path(file), file_type);
}

/** 输入已规范化，批量校验据此复用资产路径。 */
function output_path_for_asset(file_path: string, file_type: string | undefined): string {
  if (!is_game_file_type(file_type)) return file_path;
  const extension = project_asset_extension(file_path);
  if (
    extension !== GAME_ASSET_EXTENSIONS[file_type] &&
    extension !== ".zip" // 历史游戏资产保留 `.zip` 身份与输出目录。
  )
    throw new AppError("request.validation_failed", {
      message: `Invalid game file extension in "${file_path}": expected "${GAME_ASSET_EXTENSIONS[file_type]}" or ".zip".`,
      diagnostic_context: { reason: "invalid_game_asset_path", path: file_path },
    });
  const output = file_path.slice(0, -extension.length);
  if (!is_portable_relative_path(output))
    throw new AppError("file.invalid_structure", {
      message: `Invalid game output directory name "${output}": names must not contain reserved characters, end with a dot or space, or use a reserved device name.`,
      public_details: { file: output },
    });
  return output;
}

/** 目标校验与来源发现分离，改名可以复用已有目录的拼写。 */
export function validate_project_asset_target_path(args: {
  current_path: string;
  target_path: string;
  allow_existing_directory?: boolean;
}): string {
  const current_path = normalize_project_asset_path(args.current_path);
  const target = normalize_project_asset_path(args.target_path);
  if (args.allow_existing_directory && target === current_path) return target;
  if (project_asset_extension(target) !== project_asset_extension(current_path))
    throw new AppError("request.validation_failed", {
      message: `Changing "${current_path}" to "${target}" would change the file extension.`,
      public_details: { file_path: current_path },
    });
  const basename_start = target.lastIndexOf("/") + 1;
  const same_directory =
    args.allow_existing_directory &&
    target.slice(0, basename_start) === current_path.slice(0, current_path.lastIndexOf("/") + 1);
  if (!is_portable_relative_path(same_directory ? target.slice(basename_start) : target))
    throw new AppError("request.validation_failed", {
      message: `Invalid file name in "${target}": names must not contain reserved characters, end with a dot or space, or use a reserved device name.`,
      public_details: { file_path: current_path },
    });
  return target;
}

export type SourceFilePathEntry = Readonly<{
  file_path: string;
  file_type?: string | undefined;
  source_path?: string;
}>;

type SourceFilePathConflict = Readonly<{
  conflict: string;
  entries: readonly SourceFilePathEntry[];
}>;

/** 同时收集批内冲突和新来源撞已有资产的冲突，保留参与项供预演定位记录。 */
export function collect_source_file_path_conflicts(
  entries: readonly SourceFilePathEntry[],
  options: { existing?: readonly SourceFilePathEntry[]; allow_replacement?: boolean } = {},
): SourceFilePathConflict[] {
  if (entries.length === 0) return [];
  /** 资产身份和输出位置共用同一次规范化。 */
  function index(entry: SourceFilePathEntry, existing: boolean) {
    const file_path = normalize_project_asset_path(entry.file_path);
    return {
      entry,
      existing,
      asset: file_path.toLowerCase(),
      output: output_path_for_asset(file_path, entry.file_type).toLowerCase(),
    };
  }
  type IndexedEntry = ReturnType<typeof index>;
  const indexed = [
    ...entries.map((entry) => index(entry, false)),
    ...(options.existing ?? []).map((entry) => index(entry, true)),
  ];
  const groups = new Map<string, Set<SourceFilePathEntry>>();
  /** 同一冲突点可同时出现在资产身份和译文输出位置。 */
  function add_conflict(key: string, entries: readonly IndexedEntry[]) {
    const group = groups.get(key) ?? new Set<SourceFilePathEntry>();
    for (const { entry } of entries) group.add(entry);
    groups.set(key, group);
  }

  for (const space of ["asset", "output"] as const) {
    if (space === "output" && indexed.every(({ asset, output }) => asset === output)) break;
    const by_path = Map.groupBy(indexed, (entry) => entry[space]);
    for (const [key, matching] of by_path) {
      if (matching.length < 2) continue;
      const incoming = matching.filter((entry) => !entry.existing);
      if (incoming.length > 1) add_conflict(key, incoming);
      for (const existing of matching.filter((entry) => entry.existing)) {
        // 显式替换要求同一资产及同一输出位置。
        const blocked = options.allow_replacement
          ? incoming.filter(
              (entry) => entry.asset !== existing.asset || entry.output !== existing.output,
            )
          : incoming;
        if (blocked.length) add_conflict(key, [...blocked, existing]);
      }
    }
    // 只有实际被资产占用的祖先才产生冲突，共享普通目录允许并存。
    for (const entry of indexed) {
      const key = entry[space];
      for (let end = key.lastIndexOf("/"); end > 0; end = key.lastIndexOf("/", end - 1)) {
        const parent = key.slice(0, end);
        const ancestors = by_path.get(parent);
        if (!ancestors) continue;
        const blocked = entry.existing ? ancestors.filter((other) => !other.existing) : ancestors;
        if (blocked.length) add_conflict(parent, [...blocked, entry]);
      }
    }
  }
  return Array.from(groups, ([conflict, participants]) => ({
    conflict,
    entries: [...participants],
  }));
}

/** 保留一份公开结构，同时为不读取结构化详情的调用方生成可读消息。 */
export function describe_source_file_path_conflicts(conflicts: readonly SourceFilePathConflict[]) {
  const groups = conflicts.map(({ conflict, entries }) => ({
    conflict,
    files: entries.map((entry) => entry.source_path ?? entry.file_path),
  }));
  const message =
    "Conflicting file paths:\n" +
    groups.map(({ conflict, files }) => `"${conflict}" [${files.join(", ")}]`).join("\n");
  return { conflicts: groups, message };
}

/** 写入入口统一用结构化的冲突详情终止操作。 */
export function assert_no_source_file_path_conflicts(
  conflicts: readonly SourceFilePathConflict[],
): void {
  if (!conflicts.length) return;
  const details = describe_source_file_path_conflicts(conflicts);
  throw new AppError("request.validation_failed", {
    message: details.message,
    public_details: { conflicts: details.conflicts },
    diagnostic_context: { reason: "asset_path_conflict" },
  });
}

/** 导入、改名提交与译文落盘前核对最终资产集合，防止陈旧预览绕过目录独占规则。 */
export function assert_source_file_paths(
  files: Iterable<{ path: string; file_type: string }>,
): void {
  assert_no_source_file_path_conflicts(
    collect_source_file_path_conflicts(
      Array.from(files, ({ path, file_type }) => ({ file_path: path, file_type })),
    ),
  );
}
