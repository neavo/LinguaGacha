import type { KnowledgeFile } from "../../shared/project-knowledge";
import { image_record_identities } from "../file/image/image-format";
import { read_image_package } from "../file/image/image-package";
import { resolve_app_locale } from "../../domain/app-language";
import path from "node:path";
import type { AppSettingService } from "../app/app-setting-service";
import type {
  SourceInspection,
  ProjectFileCreate,
  ProjectFileReplace,
  AppliedFiles,
} from "../../shared/project-file-changes";
import type { ProjectDataSection, ProjectDataSectionRevisions } from "../../shared/project-event";
import { resolve_project_file_layout, type ProjectFileUpdate } from "./project-file-layout";
import { SOURCE_FILE_TYPES, type DiscoveredSource } from "../file/source-discovery";
import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import type { GodotPackOrder } from "../../shared/godot";
import { godot_pack_preview, read_godot_pack_orders } from "../file/godot/source";
import {
  log_source_file_diagnostics,
  source_operation_error,
  type SourceFileFailure,
} from "../file/source-file-parse-failure-reporter";
import type { GamePrepareExecution } from "../file/shared/game/prepare-worker";
import {
  assert_no_source_file_path_conflicts,
  collect_source_file_path_conflicts,
  is_game_file_type,
  normalize_project_asset_path,
  source_file_output_path,
  validate_project_asset_target_path,
} from "../../shared/project/project-asset-paths";
import type { SourceFileParseWarning } from "../file/file-format-types";
import type { WorkbenchImportFilesPreview } from "../../shared/workbench/workbench-command-planner";
import { get_section_revision, ProjectDataReader } from "./project-data-reader";
import { inherit_completed_translations } from "./project-translation-inheritance";
import type { ProjectFileRecord } from "./project-file-records";
import {
  read_json_string,
  type JsonRecord,
  type JsonValue,
  type MutableJsonRecord,
} from "../../domain/json";
import { ProjectDatabase, type ProjectAssetRecord } from "../database/database-operations";
import { FileFormatService } from "../file/file-format-service";
import {
  SourceFileParsePipeline,
  type SourceFileParseResult,
  type SourceFileParsedDraft,
} from "../file/source-file-parse-pipeline";
import type { LogWriter } from "../log/log-manager";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import { ProjectWriteStore, type ProjectAssetWrite } from "./project-write-store";
import {
  require_project_expected_section_revisions,
  type ProjectExpectedSectionRevisions,
} from "./project-write-request";
import type { ProjectOperationGate } from "../runtime-operation-gate";
import {
  build_project_item_persistent_records,
  collect_project_item_missing_public_fields,
  normalize_project_item_public_record,
  type ProjectItemPublicRecord,
  type Item,
} from "../../domain/item";
import { is_json_record } from "../../domain/json";
import {
  parse_project_settings_patch,
  read_project_language_settings,
  read_project_settings,
} from "../../domain/project-settings";
import type { ProjectWriteResult } from "../../shared/project-event";
import { compute_project_prefilter_items } from "./project-write-state";

import * as AppErrors from "../../shared/error";

// 同一物理来源可同时用于新增和多条替换，失败必须指向具体输入记录。
type FileSourceFailure = { op: "create" | "replace"; record: number; message: string };
type FileSourceInput = { original_source_path?: string }; // 回执沿用调用方提供的路径，解析使用本机路径。

type ProjectFileSection = Record<string, ProjectFileRecord>;

type ProjectWriteSnapshot = {
  asset_records: ProjectAssetRecord[];
  public_items_by_id: Map<number, ProjectItemPublicRecord>;
  files: ProjectFileSection;
};

type ProjectImportConflictAction = "skip" | "replace";

const PROJECT_SETTINGS_UPDATE_SOURCE = "project_settings_update";
// 条目、进度与项目设置都由后端从项目事实计算，请求携带这些字段视为旧载荷。
const PROJECT_DERIVED_FIELDS = [
  "items",
  "translation_extras",
  "prefilter_config",
  "project_settings",
];

type ImportProjectFileCommand = {
  source_path: string; // 用户选中的真实文件路径，只允许慢准备阶段读取
  file_path: string; // 写入 .lg asset 的相对路径，提交阶段重新做唯一性校验
};

/**
 * 承载项目同步写入，把 API Gateway 的业务写入收口到 ProjectDatabase 窄操作
 */
export class ProjectContentService {
  private readonly database: ProjectDatabase; // 所有 .lg 写入必须经由 ProjectDatabase workflow，避免项目域直接碰 SQL

  private readonly runtime_gate: ProjectOperationGate; // 用户写入与模型运行共享唯一互斥门闩

  private readonly project_path: string; // 当前公开工程路径由 API Gateway 会话状态提供，避免同步写入回读旧缓存

  private readonly write_store: ProjectWriteStore; // 工作台只提交结构性业务意图，事务和事件交给 ProjectWriteStore

  private readonly native_fs: NativeFs; // 来源解析使用宿主文件 IO，.lg 写入仍归 ProjectDatabase。

  private readonly log_manager: Pick<LogWriter, "warning"> | null; // 记录批量文件解析失败明细，不影响事务边界

  /**
   * 注入 database、互斥门闩和会话状态，保持写库边界可测试
   */
  public constructor(
    private readonly game_directory_operations: GameDirectoryOperations,
    database: ProjectDatabase,
    runtime_gate: ProjectOperationGate,
    project_path: string,
    write_store: ProjectWriteStore,
    private readonly app_settings: Pick<AppSettingService, "read_app_language">,
    native_fs: NativeFs = default_native_fs,
    log_manager: Pick<LogWriter, "warning"> | null = null,
    private readonly game_prepare_execution?: GamePrepareExecution,
  ) {
    this.database = database;
    this.runtime_gate = runtime_gate;
    this.project_path = project_path;
    this.write_store = write_store;
    this.native_fs = native_fs;
    this.log_manager = log_manager;
  }

  /** 识别只持有来源目录占用，审批前不准备或改写游戏。 */
  public async inspect_sources(
    source_paths: readonly string[],
    orders?: readonly GodotPackOrder[],
    signal?: AbortSignal,
  ): Promise<SourceInspection[]> {
    const service = await this.create_format_service(this.project_path);
    return service.with_source_directories(
      source_paths,
      async (source_signal) => {
        const inspections: SourceInspection[] = [];
        for (const source_path of source_paths) {
          const entries = await service.collect_source_file_entries(
            [source_path],
            source_signal,
            orders,
          );
          const inspection: SourceInspection = {
            source_path,
            files: [],
            godot_packs: [],
            failures: [],
          };
          for (const entry of entries) {
            const { source } = entry;
            if (source.kind === "failure") {
              inspection.failures.push({ path: entry.source_path, message: String(source.error) });
              continue;
            }
            inspection.files.push({
              path: entry.source_path,
              file_path: normalize_project_asset_path(entry.file_path),
              kind: source.kind,
              file_type:
                source.kind === "game"
                  ? source.file_type
                  : (SOURCE_FILE_TYPES.get(path.extname(entry.source_path).toLowerCase()) ?? null),
            });
            if (source.kind === "game" && source.file_type === "GODOT")
              inspection.godot_packs.push(godot_pack_preview(source.game));
          }
          inspections.push(inspection);
        }
        return inspections;
      },
      signal,
    );
  }

  /** 预演与提交共用发现和目标校验。预演只持有来源目录占用。 */
  public async inspect_file_create(create: ProjectFileCreate): Promise<DiscoveredSource[]> {
    const service = await this.create_format_service(this.project_path);
    return service.with_source_directories([create.source_path], (signal) =>
      this.collect_file_create_entries(service, create, signal),
    );
  }

  /** 普通容器即使只发现一个资产，也必须按目录入口保留布局。 */
  private async collect_file_create_entries(
    service: FileFormatService,
    create: ProjectFileCreate,
    signal: AbortSignal,
  ): Promise<DiscoveredSource[]> {
    const entries = await service.collect_source_file_entries(
      [create.source_path],
      signal,
      create.godot_pack_orders,
    );
    if (!entries.length || entries.some((entry) => entry.source.kind === "failure")) return entries;
    if (create.file_path === undefined)
      return entries.map((entry) => ({
        ...entry,
        file_path: normalize_project_asset_path(entry.file_path),
      }));
    const [entry] = entries;
    if (entries.length !== 1 || !entry || entry.from_container)
      throw new AppErrors.AppError("request.validation_failed", {
        message: `An explicit file_path requires a single file or game source: "${create.source_path}".`,
      });
    const file_path = validate_project_asset_target_path({
      current_path: entry.file_path,
      target_path: create.file_path,
    });
    // 在批量冲突检查前定位到填写了不可落盘的游戏输出目录的记录。
    if (is_game_file_type(entry.file_type)) source_file_output_path(file_path, entry.file_type);
    return [{ ...entry, file_path }];
  }

  /** 调用方持有工程写入占用，来源准备结束后才进入资产事务。 */
  public async apply_file_changes(args: {
    projectPath: string;
    source: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    revisionSections: ProjectDataSection[];
    sourcePaths?: readonly string[];
    knowledgeUpdate?: KnowledgeFile; // 文件批次同事务附带的免审批工程知识更新。
    creates: readonly (ProjectFileCreate & FileSourceInput)[];
    replaces?: readonly (ProjectFileReplace & FileSourceInput)[];
    updates: readonly ProjectFileUpdate[];
    deletes: readonly string[];
    signal: AbortSignal;
  }): Promise<
    | {
        kind: "applied";
        write: ProjectWriteResult;
        sectionRevisions: ProjectDataSectionRevisions;
        files: AppliedFiles;
        knowledgeUpdated: boolean; // 显式附带的工程知识内容是否实际发生变化。
        directory_changes: string[];
      }
    | {
        kind: "source_failed";
        failures: FileSourceFailure[];
        directory_changes: string[];
      }
  > {
    // 准备游戏前拒绝过期基线，避免先改写来源目录再发现工程已变化。
    await this.write_store.check_section_revisions(
      args.projectPath,
      args.expectedSectionRevisions,
      args.revisionSections,
    );
    const current_assets = await this.database.get_all_asset_records(args.projectPath);
    const replaces = args.replaces ?? [];
    const targets = [
      ...args.deletes,
      ...args.updates.map((row) => row.file_path),
      ...replaces.map((row) => row.file_path),
    ];
    if (
      new Set(targets).size !== targets.length ||
      replaces.some((row) => !current_assets.some((asset) => asset.path === row.file_path))
    )
      throw new AppErrors.AppError("request.validation_failed");
    const occupied = resolve_project_file_layout(current_assets, args.deletes, args.updates);
    let parsed: SourceFileParseResult = {
      file_drafts: [],
      failures: [],
      warnings: [],
      directory_changes: [],
    };
    const entries: (DiscoveredSource & { record: number })[] = [];
    const failures: FileSourceFailure[] = [];
    if (args.creates.length) {
      const service = await this.create_format_service(args.projectPath);
      const imported = await service.with_source_directories(
        args.creates.map((entry) => entry.source_path),
        async (signal) => {
          for (const [record, create] of args.creates.entries()) {
            const discovered = await this.collect_file_create_entries(service, create, signal);
            if (!discovered.length)
              failures.push({
                op: "create",
                record,
                message: "No supported files found.",
              });
            for (const entry of discovered) {
              if (entry.source.kind === "failure")
                failures.push({
                  op: "create",
                  record,
                  message: String(entry.source.error),
                });
              else entries.push({ ...entry, record });
            }
          }
          if (failures.length) return null;
          assert_no_source_file_path_conflicts(
            collect_source_file_path_conflicts(entries, {
              existing: occupied.map(({ path, file_type }) => ({ file_path: path, file_type })),
            }),
          );
          return new SourceFileParsePipeline(service).parse_sources(entries, signal);
        },
        args.signal,
      );
      if (imported === null) return { kind: "source_failed", failures, directory_changes: [] };
      parsed = imported;
      this.log_source_diagnostics(parsed.failures, parsed.warnings);
      for (const failure of parsed.failures) {
        if (parsed.file_drafts.some((file) => file.file_path === failure.file_path)) continue;
        const entry = entries.find((entry) => entry.file_path === failure.file_path)!;
        failures.push({
          op: "create",
          record: entry.record,
          message: String(failure.error),
        });
      }
    }
    for (const [record, replace] of replaces.entries()) {
      const service = await this.create_format_service(args.projectPath);
      const replacement = await service.with_source_directories(
        [replace.source_path],
        async (signal) => {
          const sources = await service.collect_source_file_entries([replace.source_path], signal);
          if (sources.length !== 1) throw new AppErrors.AppError("request.validation_failed");
          return new SourceFileParsePipeline(service).parse_sources(sources, signal);
        },
        args.signal,
      );
      parsed.directory_changes.push(...replacement.directory_changes);
      const draft = replacement.file_drafts[0];
      if (
        replacement.failures.length ||
        !draft ||
        draft.file_type !==
          current_assets.find((asset) => asset.path === replace.file_path)!.file_type
      )
        failures.push({
          op: "replace",
          record,
          message: "Replacement source is invalid or has a different format",
        });
      else {
        draft.file_path = replace.file_path;
        for (const item of draft.parsed_items) item.file_path = replace.file_path;
        parsed.file_drafts.push(draft);
      }
    }
    if (failures.length)
      return { kind: "source_failed", failures, directory_changes: parsed.directory_changes };
    try {
      const prepared = await this.prepare_imported_files(
        args.projectPath,
        parsed.file_drafts,
        current_assets.filter((asset) =>
          occupied.some((file) => file.path === asset.path && file.previous_path === asset.path),
        ),
        new Set([
          ...entries
            .filter((entry) => args.creates[entry.record]!.inheritance_mode === "inherit")
            .map((entry) => entry.file_path),
          ...replaces
            .filter((row) => row.inheritance_mode === "inherit")
            .map((row) => row.file_path),
        ]),
      );
      // 新增和替换共享解析、预过滤和单次资产事务。
      const { itemIdsByFile, ...result } = await this.write_store.apply_file_changes({
        ...args,
        sourceRecord: {
          paths: args.sourcePaths ?? [],
          locale: resolve_app_locale(this.app_settings.read_app_language()),
        },
        creates: prepared.creates,
        replacements: prepared.replacements,
      });
      return {
        kind: "applied",
        ...result,
        directory_changes: parsed.directory_changes,
        files: {
          replaced: replaces.map((row) => ({
            file_path: row.file_path,
            source_path: row.original_source_path ?? row.source_path,
            preserved: prepared.preserved.get(row.file_path) ?? 0,
            inherited: prepared.inherited.get(row.file_path) ?? 0,
            contested: (prepared.contested.get(row.file_path) ?? []).map((group) =>
              group.map((index) => itemIdsByFile.get(row.file_path)![index]!),
            ),
          })),
          updated: args.updates.length,
          deleted: args.deletes.length,
          created: args.creates.map((create, record) => {
            const source_entries = entries.filter((entry) => entry.record === record);
            const paths = new Set(source_entries.map((entry) => entry.file_path));
            const drafts = parsed.file_drafts.filter((file) => paths.has(file.file_path));
            return {
              source_path: create.original_source_path ?? create.source_path,
              files: drafts.length,
              items: drafts.reduce((count, file) => count + file.parsed_items.length, 0),
              inherited: [...paths].reduce(
                (count, path) => count + (prepared.inherited.get(path) ?? 0),
                0,
              ),
              contested: [...paths].flatMap((path) =>
                (prepared.contested.get(path) ?? []).map((group) =>
                  group.map((index) => itemIdsByFile.get(path)![index]!),
                ),
              ),
              parse_failed: parsed.failures
                .filter((failure) => paths.has(failure.file_path))
                .map((failure) => failure.file_path),
            };
          }),
        },
      };
    } catch (error) {
      throw source_operation_error(
        error,
        parsed.directory_changes,
        AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed"
          ? parsed.file_drafts.length
          : 0,
      );
    }
  }

  /** 工作台与 AGENT 共用整包导入：新条目先过滤再继承，原稿与条目在统一资产事务提交。 */
  private async prepare_imported_files(
    project_path: string,
    drafts: readonly SourceFileParsedDraft[],
    assets: readonly ProjectAssetRecord[],
    inherit_paths: ReadonlySet<string>,
  ) {
    const files: ProjectFileSection = {};
    const items: Record<string, ProjectItemPublicRecord> = {};
    let id = 0; // 预过滤使用临时身份，提交时由数据库分配真实身份。
    for (const [sort_index, file] of drafts.entries()) {
      files[file.file_path] = {
        file_path: file.file_path,
        file_type: file.file_type,
        sort_index,
      };
      for (const item of file.parsed_items) {
        id += 1;
        items[String(id)] = this.normalize_public_item({ ...item, id, file_path: file.file_path });
      }
    }
    const preserved = new Map<string, number>();
    const inherited = new Map<string, number>();
    const contested = new Map<string, number[][]>(); // 文件内条目索引，提交后才映射为数据库 ID。
    let prepared_items = items;
    if (drafts.length) {
      const settings = read_project_settings(await this.database.get_all_meta(project_path));
      prepared_items = compute_project_prefilter_items({ state: { files, items }, ...settings });
      if (inherit_paths.size) {
        const old_items = [
          ...this.to_public_items_by_id(await this.database.get_all_items(project_path)).values(),
        ];
        const candidates = Object.values(prepared_items).filter((item) =>
          inherit_paths.has(item.file_path),
        );
        for (const draft of drafts) {
          if (
            draft.file_type !== "IMAGE" ||
            !inherit_paths.has(draft.file_path) ||
            !assets.some((asset) => asset.path === draft.file_path && asset.file_type === "IMAGE")
          )
            continue;
          const oldContent = await this.database.read_asset_content(project_path, draft.file_path);
          if (!oldContent)
            throw new AppErrors.AppError("file.not_found", {
              public_details: { file: draft.file_path },
            });
          const before = read_image_package(oldContent, draft.file_path, {
            stored: true,
          });
          const after = draft.image!; // 新包在解析入口已校验，复用结果避免再次展开大包。
          const previous = image_record_identities(before.book, before.records);
          const current = image_record_identities(after.book, after.records);
          const oldByRow = new Map(
            old_items
              .filter((item) => item.file_path === draft.file_path)
              .map((item) => [item.row_number, item]),
          );
          const newByRow = new Map(
            candidates
              .filter((item) => item.file_path === draft.file_path)
              .map((item) => [item.row_number, item]),
          );
          for (const [identity, next] of current) {
            const old = previous.get(identity);
            const source = old && oldByRow.get(old.row);
            const target = newByRow.get(next.row);
            if (
              !old ||
              !source ||
              !target ||
              (source.status !== "PROCESSED" && source.status !== "EXCLUDED") ||
              old.image !== next.image ||
              source.src !== next.source
            )
              continue;
            target.dst = source.dst;
            target.name_dst = source.name_dst;
            target.status = source.status;
            if (source.status === "PROCESSED")
              preserved.set(draft.file_path, (preserved.get(draft.file_path) ?? 0) + 1);
          }
        }
        const pending = candidates.filter((item) => item.status !== "PROCESSED"); // 记录继承前的未完成条目。
        const inheritance = inherit_completed_translations(old_items, candidates, "fill");
        // 文件内索引沿用临时 ID 顺序，与下方持久化记录的写入顺序一致。
        const file_indexes = new Map<ProjectItemPublicRecord, number>();
        for (const file_items of Map.groupBy(candidates, (item) => item.file_path).values())
          for (const [index, item] of file_items.entries()) file_indexes.set(item, index);
        for (const group of inheritance.contested) {
          const by_file = Map.groupBy(
            group.map((index) => candidates[index]!),
            (item) => item.file_path,
          );
          for (const [file_path, file_items] of by_file) {
            const groups = contested.get(file_path) ?? [];
            groups.push(file_items.map((item) => file_indexes.get(item)!));
            contested.set(file_path, groups);
          }
        }
        for (const item of pending)
          if (item.status === "PROCESSED")
            inherited.set(item.file_path, (inherited.get(item.file_path) ?? 0) + 1);
      }
    }
    const persistent = build_project_item_persistent_records(prepared_items).map((item) => {
      const record: MutableJsonRecord = { ...item };
      delete record["id"]; // 每次重建分配新身份，不能把旧行号当作继承依据。
      return record;
    });
    const by_file = Map.groupBy(persistent, (item) => item["file_path"]);
    const creates: (Extract<ProjectAssetWrite, { kind: "add" }> & { items: JsonRecord[] })[] = [];
    const replacements: (Extract<ProjectAssetWrite, { kind: "update" }> & {
      items: JsonRecord[];
    })[] = [];
    const existing_paths = new Set(assets.map((asset) => asset.path));
    const next_sort = assets.reduce((max, asset) => Math.max(max, asset.sort_order), -1) + 1;
    for (const file of drafts) {
      const fields = {
        path: file.file_path,
        fileType: file.file_type,
        content: file.content,
        items: by_file.get(file.file_path) ?? [],
      };
      if (existing_paths.has(file.file_path)) replacements.push({ kind: "update", ...fields });
      else
        creates.push({
          kind: "add",
          ...fields,
          sortOrder: next_sort + creates.length,
        });
    }
    return { creates, replacements, preserved, inherited, contested };
  }

  /** 预览只发现来源并确认目标，内容准备由正式导入持有。 */
  public async preview_import_files(request: JsonRecord): Promise<WorkbenchImportFilesPreview> {
    const project_path = this.project_path;
    const format_service = await this.create_format_service(project_path);
    const source_paths = this.normalize_string_list(request["source_paths"]);
    const sources = await format_service.with_source_directories(source_paths, (signal) =>
      format_service.collect_source_file_entries(source_paths, signal),
    );
    const snapshot = await this.database.read(project_path, (reader) => ({
      assets: reader.get_all_asset_records(project_path),
      files_revision: get_section_revision(reader.get_all_meta(project_path), "files"),
    }));
    const entries = sources.map((entry) => ({
      ...entry,
      file_path: normalize_project_asset_path(entry.file_path),
    }));
    assert_no_source_file_path_conflicts(
      collect_source_file_path_conflicts(entries, {
        existing: snapshot.assets.map(({ path, file_type }) => ({ file_path: path, file_type })),
        allow_replacement: true,
      }),
    );
    const existing = new Map(
      snapshot.assets.map((asset) => [
        normalize_project_asset_path(asset.path).toLowerCase(),
        asset.path,
      ]),
    );
    const godot_packs = entries.flatMap(({ source }) =>
      source.kind === "game" && source.file_type === "GODOT"
        ? [godot_pack_preview(source.game)]
        : [],
    );
    return {
      files_revision: snapshot.files_revision,
      contains_game: entries.some(({ source }) => source.kind === "game"),
      ...(godot_packs.length > 0 ? { godot_packs } : {}),
      files: entries.map((entry) => {
        const target = normalize_project_asset_path(entry.file_path);
        const previous = existing.get(target.toLowerCase());
        return {
          source_path: entry.source_path,
          file_path: previous ?? target,
          conflict: previous !== undefined,
        };
      }),
    };
  }

  /** 请求只携带用户选择的入口，不能从展开的资产路径反推。 */
  private read_source_paths(value: JsonValue | undefined): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((path) => typeof path !== "string"))
      throw new AppErrors.AppError("request.validation_failed");
    return (value as string[]).map((path) => path.trim()).filter(Boolean);
  }

  /** 导入工作台文件，并按同名策略同步新增或替换文件事实。 */
  public async import_files(request: JsonRecord): Promise<ProjectWriteResult> {
    const project_path = this.project_path;
    return this.runtime_gate.run_project_write(async (signal) => {
      this.assert_no_legacy_fields(request, PROJECT_DERIVED_FIELDS);
      const source_paths = this.read_source_paths(request["source_paths"]);
      const conflict_action = this.normalize_import_conflict_action(request["conflict_action"]);
      const file_commands = this.normalize_import_file_commands(request["files"]);
      if (file_commands.length === 0) {
        throw new AppErrors.AppError("request.validation_failed");
      }
      const expected_revisions = require_project_expected_section_revisions(
        request["expected_section_revisions"],
      );
      // 陈旧确认必须在修改游戏目录之前退出，提交仍复核同一修订契约。
      await this.write_store.check_section_revisions(project_path, expected_revisions, [
        "files",
        "items",
      ]);
      const asset_records = await this.database.get_all_asset_records(project_path);
      const existing_record_by_key = new Map(
        asset_records.map((record) => [
          normalize_project_asset_path(record.path).toLowerCase(),
          record,
        ]),
      );
      const godot_orders = read_godot_pack_orders(request["godot_pack_orders"]);
      const parse_result = await this.parse_import_file_commands(
        project_path,
        existing_record_by_key,
        file_commands,
        conflict_action,
        signal,
        godot_orders,
      );
      this.log_source_diagnostics(parse_result.failures, parse_result.warnings);
      let saved_assets = 0;
      try {
        signal.throwIfAborted();
        // 替换失败保留旧资产；新增失败仍保存已取得的原稿并报告诊断。
        const failed = new Set(parse_result.failures.map((failure) => failure.file_path));
        const drafts = parse_result.file_drafts.filter(
          (file) =>
            !failed.has(file.file_path) ||
            !existing_record_by_key.has(normalize_project_asset_path(file.file_path).toLowerCase()),
        );
        if (!drafts.length) throw no_processed_targets_error(parse_result.failures.length > 0);
        const prepared = await this.prepare_imported_files(
          project_path,
          drafts,
          asset_records,
          new Set(
            request["inheritance_mode"] === "inherit" ? drafts.map((file) => file.file_path) : [],
          ),
        );
        const imported_files = [...prepared.creates, ...prepared.replacements];
        const { write: write_result } = await this.write_store
          .apply_file_changes({
            projectPath: project_path,
            expectedSectionRevisions: expected_revisions,
            revisionSections: ["files", "items"],
            source: "project_import_files",
            sourceRecord: {
              paths: source_paths,
              locale: resolve_app_locale(this.app_settings.read_app_language()),
            },
            creates: prepared.creates,
            replacements: prepared.replacements,
            updates: [],
            deletes: [],
          })
          .catch((error: unknown) => {
            throw source_operation_error(
              error,
              parse_result.directory_changes,
              AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed"
                ? imported_files.length
                : 0,
            );
          });
        saved_assets = imported_files.length;
        return {
          ...write_result,
          source_operation: {
            saved_assets,
            directory_changes: parse_result.directory_changes,
          },
        };
      } catch (error) {
        if (signal.aborted) throw error;
        throw source_operation_error(error, parse_result.directory_changes, saved_assets);
      }
    });
  }

  /**
   * 重置指定工作台文件的条目事实，并重建翻译进度
   */
  public async reset_files(request: JsonRecord): Promise<ProjectWriteResult> {
    const project_path = this.project_path;
    return this.runtime_gate.run_project_write(async (signal) => {
      this.assert_no_legacy_fields(request, PROJECT_DERIVED_FIELDS);
      const file_paths = this.normalize_string_list(request["file_paths"]);
      if (file_paths.length === 0) {
        throw new AppErrors.AppError("request.validation_failed");
      }
      const snapshot = await this.read_project_write_snapshot(project_path);
      this.assert_file_paths_exist(snapshot.asset_records, file_paths);
      const targets = new Set(file_paths);
      const records = snapshot.asset_records.filter((record) => targets.has(record.path));
      const expected = require_project_expected_section_revisions(
        request["expected_section_revisions"],
      );
      await this.write_store.check_section_revisions(project_path, expected, ["files", "items"]);
      return await this.rebuild_assets(
        project_path,
        snapshot,
        records,
        {
          source: "project_reset_files",
          expectedSectionRevisions: expected,
        },
        signal,
      );
    });
  }

  /**
   * 删除工作台文件与对应条目，并重建翻译进度
   */
  public async delete_files(request: JsonRecord): Promise<ProjectWriteResult> {
    const file_paths = this.normalize_string_list(request["file_paths"]);
    if (file_paths.length === 0) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    return this.commit_workbench_file_changes(request, "project_delete_files", {
      updates: [],
      deletes: file_paths,
    });
  }

  /** 改名迁移资产路径，条目与译文随资产保留，名称规则由文件布局统一校验。 */
  public async rename_file(request: JsonRecord): Promise<ProjectWriteResult> {
    const file_path = request["file_path"];
    const new_file_path = request["new_file_path"];
    if (typeof file_path !== "string" || typeof new_file_path !== "string") {
      throw new AppErrors.AppError("request.validation_failed");
    }
    return this.commit_workbench_file_changes(request, "project_rename_file", {
      updates: [{ file_path, new_file_path, line: 1 }],
      deletes: [],
    });
  }

  /** 工作台删除与改名不经来源准备，直接提交资产结构事务。 */
  private async commit_workbench_file_changes(
    request: JsonRecord,
    source: string,
    changes: { updates: ProjectFileUpdate[]; deletes: string[] },
  ): Promise<ProjectWriteResult> {
    return this.runtime_gate.run_project_write(async () => {
      this.assert_no_legacy_fields(request, PROJECT_DERIVED_FIELDS);
      const { write } = await this.write_store.apply_file_changes({
        projectPath: this.project_path,
        expectedSectionRevisions: require_project_expected_section_revisions(
          request["expected_section_revisions"],
        ),
        revisionSections: ["files", "items"],
        source,
        creates: [],
        ...changes,
      });
      return write;
    });
  }

  /**
   * 持久化完整文件顺序，确保拖拽重排只影响 files section
   */
  public async reorder_files(request: JsonRecord): Promise<ProjectWriteResult> {
    const project_path = this.project_path;
    return this.runtime_gate.run_project_write(async () => {
      const ordered_paths = this.normalize_string_list(request["ordered_file_paths"]);
      const current_paths = (await this.database.get_all_asset_records(project_path)).map(
        (record) => record.path,
      );
      this.assert_complete_path_order(current_paths, ordered_paths);
      return await this.write_store.reorder_project_files({
        projectPath: project_path,
        expectedSectionRevisions: require_project_expected_section_revisions(
          request["expected_section_revisions"],
        ),
        orderedPaths: ordered_paths,
      });
    });
  }

  /**
   * 在工程写租约内读取当前设置并合并补丁。预过滤输入变化时随重算后的条目一起提交。
   */
  public async update_project_settings(request: JsonRecord): Promise<ProjectWriteResult> {
    const patch = parse_project_settings_patch(request);
    return this.runtime_gate.run_project_write(async () => {
      const project_path = this.project_path;
      const meta = await this.database.get_all_meta(project_path);
      const current = read_project_settings(meta);
      const settings = { ...current, ...patch };
      const prefilter_changed =
        settings.source_language !== current.source_language ||
        settings.mtool_optimizer_enable !== current.mtool_optimizer_enable;
      if (!prefilter_changed) {
        return settings.target_language === current.target_language
          ? { accepted: true, changes: [] }
          : await this.write_store.apply_project_settings_meta({
              projectPath: project_path,
              source: PROJECT_SETTINGS_UPDATE_SOURCE,
              meta: { target_language: settings.target_language },
            });
      }
      const snapshot = await this.read_project_write_snapshot(project_path);
      const items = compute_project_prefilter_items({
        state: {
          files: snapshot.files,
          items: this.public_item_record(snapshot.public_items_by_id.values()),
        },
        ...settings,
      });
      return await this.write_store.replace_project_items({
        projectPath: project_path,
        requireExpectedSectionRevisions: false,
        revisionSections: ["project", "items"],
        source: PROJECT_SETTINGS_UPDATE_SOURCE,
        updatedSections: ["project", "items"],
        items: build_project_item_persistent_records(items),
        meta: settings,
      });
    });
  }

  /**
   * 提交翻译重置结果；命令表达当前事实操作，进入项目写 lease 后才读取工程数据
   */
  public async reset_translation(request: JsonRecord): Promise<ProjectWriteResult> {
    const project_path = this.project_path;
    const mode = read_json_string(request["mode"]).toLowerCase();
    this.assert_no_legacy_fields(request, [
      ...PROJECT_DERIVED_FIELDS,
      "expected_section_revisions",
    ]);
    return this.runtime_gate.run_project_write(async (signal) => {
      if (mode === "all") {
        const snapshot = await this.read_project_write_snapshot(project_path);
        return await this.rebuild_assets(
          project_path,
          snapshot,
          snapshot.asset_records,
          { source: "translation_reset" },
          signal,
        );
      }
      throw new AppErrors.AppError("request.validation_failed");
    });
  }

  /**
   * 文件导入同名策略必须由页面确认后显式提交，避免后端猜测用户意图
   */
  private normalize_import_conflict_action(
    value: JsonValue | undefined,
  ): ProjectImportConflictAction {
    if (value === "skip" || value === "replace") {
      return value;
    }
    throw new AppErrors.AppError("request.validation_failed", {
      diagnostic_context: { reason: "invalid_import_conflict_action" },
    });
  }

  /**
   * 工作台导入文件 command 只承载用户意图；解析、id、预过滤和继承都在后端侧完成
   */
  private normalize_import_file_commands(value: JsonValue | undefined): ImportProjectFileCommand[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .filter((item): item is JsonRecord => is_json_record(item))
      .map((item) => {
        this.assert_no_legacy_fields(item, ["file_record", "parsed_items"]);
        return {
          source_path: typeof item["source_path"] === "string" ? item["source_path"] : "",
          file_path: typeof item["file_path"] === "string" ? item["file_path"] : "",
        };
      })
      .filter((item) => item.source_path.trim() !== "" && item.file_path.trim() !== "");
  }

  /** 在来源准备前固定身份并检查完整目标集合，避免无效目标修改游戏。 */
  private async parse_import_file_commands(
    project_path: string,
    by_path: ReadonlyMap<string, ProjectAssetRecord>,
    files: readonly ImportProjectFileCommand[],
    conflict_action: ProjectImportConflictAction,
    signal: AbortSignal,
    orders?: readonly GodotPackOrder[],
  ): Promise<SourceFileParseResult> {
    const format_service = await this.create_format_service(project_path);
    return format_service.with_source_directories(
      files.map((file) => file.source_path),
      async (signal) => {
        const commands = await format_service.discover_import_sources(
          files.map((file) => {
            const file_path = normalize_project_asset_path(file.file_path);
            const asset = by_path.get(file_path.toLowerCase());
            return {
              source_path: file.source_path,
              file_path: asset?.path ?? file_path,
              file_type: asset?.file_type,
            };
          }),
          signal,
          orders,
        );
        assert_no_source_file_path_conflicts(
          collect_source_file_path_conflicts(commands, {
            existing: Array.from(by_path.values(), ({ path, file_type }) => ({
              file_path: path,
              file_type,
            })),
            allow_replacement: true,
          }),
        );
        const selected = commands.flatMap((command) => {
          const existing = by_path.get(
            normalize_project_asset_path(command.file_path).toLowerCase(),
          );
          if (!existing) return [command];
          return conflict_action === "skip" ? [] : [{ ...command, file_type: existing.file_type }];
        });
        // 跳过全部同名资产时没有待准备的来源。
        if (!selected.length) throw no_processed_targets_error();
        return new SourceFileParsePipeline(format_service).parse_sources(selected, signal);
      },
      signal,
    );
  }

  /** 导入与重解析在取得结果后逐条记录一次来源失败和脚本位置。 */
  private log_source_diagnostics(
    failures: readonly SourceFileFailure[],
    warnings: readonly SourceFileParseWarning[],
  ): void {
    log_source_file_diagnostics({
      failures,
      warnings,
      log_manager: this.log_manager,
      source: "project-import",
    });
  }

  /**
   * 旧 payload 字段出现时直接拒绝，避免渲染进程事实生成路径继续悄悄可用
   */
  private assert_no_legacy_fields(request: JsonRecord, fields: string[]): void {
    for (const field of fields) {
      if (field in request) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "legacy_payload_field", field },
        });
      }
    }
  }

  /**
   * 文件解析使用项目目标语言
   */
  private async create_format_service(project_path: string): Promise<FileFormatService> {
    const languages = read_project_language_settings(
      await this.database.get_all_meta(project_path),
    );
    return new FileFormatService(
      this.game_directory_operations,
      {
        target_language: languages.target_language,
      },
      this.native_fs,
      this.game_prepare_execution,
    );
  }

  /**
   * 按本次操作的目标路径读取资产与条目身份。
   */
  private async read_project_write_snapshot(project_path: string): Promise<ProjectWriteSnapshot> {
    return this.database.read(project_path, (reader) => {
      const asset_records = reader.get_all_asset_records(project_path);
      const item_records = reader.get_all_items(project_path);
      const public_items_by_id = this.to_public_items_by_id(item_records);
      return {
        asset_records,
        public_items_by_id,
        files: new ProjectDataReader(reader).build_files_record_block(project_path),
      };
    });
  }

  /**
   * 数据库持久 item 先升格为公开 DTO，后续算法不再接触 id/row 内部字段
   */
  private to_public_items_by_id(items: MutableJsonRecord[]): Map<number, ProjectItemPublicRecord> {
    const public_items = new Map<number, ProjectItemPublicRecord>();
    for (const item of items) {
      const public_item = normalize_project_item_public_record(item);
      if (public_item !== null) {
        public_items.set(public_item.item_id, { ...public_item });
      }
    }
    return public_items;
  }

  /**
   * 按 item_id 组装预过滤输入并复制条目，避免预过滤或继承修改上游快照。
   */
  private public_item_record(
    items: Iterable<ProjectItemPublicRecord>,
  ): Record<string, ProjectItemPublicRecord> {
    const record: Record<string, ProjectItemPublicRecord> = {};
    for (const item of items) {
      record[String(item.item_id)] = { ...item };
    }
    return record;
  }

  /**
   * 新解析 item 必须立刻拥有完整公开 DTO，避免后续预过滤和继承处理半成品
   */
  private normalize_public_item(value: unknown): ProjectItemPublicRecord {
    const public_item = normalize_project_item_public_record(value);
    if (public_item === null) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: {
          reason: "item_incomplete",
          missing_fields: collect_project_item_missing_public_fields(value),
        },
      });
    }
    return public_item;
  }

  /**
   * 新增 item id 从当前最大公开 id 之后递增，避免与既有数据库事实冲突
   */
  private next_item_id_seed(items: Map<number, ProjectItemPublicRecord>): number {
    let seed = 0;
    for (const item_id of items.keys()) {
      seed = Math.max(seed, item_id);
    }
    return seed;
  }

  /** 按资产完整重建取得原稿的资产，保留其他资产的条目，并在同一事务提交最终事实。 */
  private async rebuild_assets(
    project_path: string,
    snapshot: ProjectWriteSnapshot,
    records: ProjectAssetRecord[],
    command:
      | { source: "translation_reset" }
      | {
          source: "project_reset_files";
          expectedSectionRevisions: ProjectExpectedSectionRevisions;
        },
    signal?: AbortSignal,
  ): Promise<ProjectWriteResult> {
    const assets = await this.reparse_assets(project_path, records, signal);
    const meta = await this.database.get_all_meta(project_path);
    const settings = read_project_settings(meta);
    let next_item_id = this.next_item_id_seed(snapshot.public_items_by_id); // 新身份不沿用旧解析结果的行号。
    const reset_items = [...assets.values()]
      .flat()
      .map((item) => this.normalize_public_item({ ...item, id: ++next_item_id }));
    const items = compute_project_prefilter_items({
      state: { files: snapshot.files, items: this.public_item_record(reset_items) },
      ...settings,
    });
    // 预过滤以文件为界，原样保留未重建的条目。
    for (const item of snapshot.public_items_by_id.values())
      if (!assets.has(item.file_path)) items[String(item.item_id)] = item;
    signal?.throwIfAborted(); // 重建与预过滤完成后，取消仍须阻止重置事务开始。
    return await this.write_store.replace_project_items({
      projectPath: project_path,
      ...(command.source === "translation_reset"
        ? { requireExpectedSectionRevisions: false as const, revisionSections: ["items" as const] }
        : {
            expectedSectionRevisions: command.expectedSectionRevisions,
            revisionSections: ["files" as const, "items" as const],
          }),
      source: command.source,
      updatedSections: ["items"],
      items: build_project_item_persistent_records(items),
    });
  }

  /** 逐资产从保存的原稿重建，接纳规则与导入一致。没有资产取得原稿时失败。 */
  private async reparse_assets(
    project_path: string,
    records: ProjectAssetRecord[],
    signal?: AbortSignal,
  ): Promise<Map<string, Item[]>> {
    const pipeline = new SourceFileParsePipeline(await this.create_format_service(project_path));
    const assets = new Map<string, Item[]>();
    const failures: SourceFileFailure[] = [];
    const warnings: SourceFileParseWarning[] = [];

    for (const record of records) {
      signal?.throwIfAborted();
      let content: Uint8Array | null;
      try {
        content = await this.database.read_asset_content(project_path, record.path);
        if (content === null) {
          throw new AppErrors.AppError("file.not_found", {
            diagnostic_context: { asset_path: record.path },
          });
        }
      } catch (error) {
        if (signal?.aborted) throw error; // 取消不能归为单个资产的读取失败。
        failures.push({ source_path: record.path, file_path: record.path, error });
        continue; // 未取得原稿的资产保留已有条目。
      }
      const parsed = await pipeline.parse_asset_draft(
        {
          source_path: record.path,
          file_path: record.path,
          file_type: record.file_type,
          content,
        },
        signal,
      );
      assets.set(record.path, parsed.draft.parsed_items);
      warnings.push(...parsed.warnings);
      if (parsed.failure) failures.push(parsed.failure);
    }
    this.log_source_diagnostics(failures, warnings);
    if (!assets.size) throw no_processed_targets_error(records.length > 0);
    return assets;
  }

  /**
   * 校验工作台路径必须存在，避免删除或重置不存在的 asset
   */
  private assert_file_paths_exist(asset_records: ProjectAssetRecord[], file_paths: string[]): void {
    if (file_paths.length === 0) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const existing = new Set(asset_records.map((record) => record.path));
    for (const file_path of file_paths) {
      if (!existing.has(file_path)) {
        throw new AppErrors.AppError("file.not_found", {
          public_details: { file_path },
        });
      }
    }
  }

  /**
   * 校验重排序 payload 完整覆盖当前 asset 集合
   */
  private assert_complete_path_order(current_paths: string[], ordered_paths: string[]): void {
    if (current_paths.length !== ordered_paths.length) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const current = new Set(current_paths);
    const ordered = new Set(ordered_paths);
    if (current.size !== ordered.size) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    for (const file_path of current) {
      if (!ordered.has(file_path)) {
        throw new AppErrors.AppError("request.validation_failed");
      }
    }
  }

  /**
   * 归一字符串数组，路径列表和 ordered id 都复用这一层
   */
  private normalize_string_list(value: JsonValue | undefined): string[] {
    return Array.isArray(value)
      ? value.map((item) => read_json_string(item)).filter((item) => item !== "")
      : [];
  }
}

/** 没有目标实际处理时失败。尝试过的来源未能保存归为解析失败，其余为无可处理目标。 */
function no_processed_targets_error(parse_failed = false): AppErrors.AppError {
  return new AppErrors.AppError(parse_failed ? "file.parse_failed" : "request.validation_failed", {
    diagnostic_context: { reason: "no_processed_targets" },
  });
}
