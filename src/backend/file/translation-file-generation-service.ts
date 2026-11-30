import { GameDirectoryOperations } from "./shared/game/game-directory-operations";
import { AppError, is_app_error } from "../../shared/error";
import { requires_agent_generation } from "../../shared/translation-generation";
import type { ProjectOperationGate } from "../runtime-operation-gate";
import type { ProjectWriteStore } from "../project/project-write-store";
import { is_json_record } from "../../domain/json";
import type {
  GenerateFilesOptions,
  TranslationOutputPaths,
  TranslationFileGenerationResult,
} from "../../shared/translation-generation";
import path from "node:path";
import type { JsonRecord } from "../../domain/json";

import type { ProjectDatabase } from "../database/database-operations";
import type { LogWriter } from "../log/log-manager";
import { AppSettingService } from "../app/app-setting-service";
import { FileFormatService } from "./file-format-service";
import { type Item, create_item } from "../../domain/item";
import { resolve_app_locale, type AppLanguage } from "../../domain/app-language";
import { normalize_setting_snapshot, type SettingSnapshot } from "../../domain/setting";
import {
  build_project_execution_settings,
  read_project_language_settings,
} from "../../domain/project-settings";
import { create_text_resolver, format_i18n_message, type LocaleKey } from "../../shared/i18n";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import type { GeneratedFilePaths } from "./file-format-types";
import { build_project_item_duplicate_key } from "../../shared/project/project-item-duplicates";

const FILE_GENERATION_LOG_SOURCE = "translation-generation"; // 各入口共用日志来源，便于按文件域筛选。

type GenerationTarget = Readonly<{
  paths: GeneratedFilePaths;
  writeback_path?: string; // 提供目录时才生成 Agent 写回输入，且不预建空双语目录。
}>;

export type OutputFolderOpener = (output_path: string) => Promise<void>;

/**
 * 文件译文生成服务承载全部公开文件格式写回和译文生成目录语义
 */
export class TranslationFileGenerationService {
  /**
   * 译文生成服务依赖当前 .lg 数据库、设置和项目会话，不直接读取渲染进程状态
   */
  public constructor(
    private readonly runtime_gate: Pick<
      ProjectOperationGate,
      "run_project_write" | "run_agent_project_write"
    >,
    private readonly write_store: Pick<ProjectWriteStore, "check_section_revisions">,
    private readonly game_directory_operations: GameDirectoryOperations,
    private readonly database: ProjectDatabase, // 译文生成读取工程事实和原稿资产的入口
    private readonly app_setting_service: AppSettingService, // 译文生成格式和完成后动作
    private readonly project_path: string, // 当前 .lg 工程身份
    private readonly fonts_directory: string,
    private readonly output_folder_opener: OutputFolderOpener, // 宿主打开目录的副作用
    private readonly log_manager?: Pick<LogWriter, "info" | "error">, // 译文生成诊断
    private readonly native_fs: NativeFs = default_native_fs, // 目录检查与文件写盘
  ) {}

  /**
   * GUI 译文生成固定本次设置快照，读取项目条目并补齐重复译文。
   */
  public async generate_files(request: unknown): Promise<TranslationFileGenerationResult> {
    return this.runtime_gate.run_project_write(() =>
      this.run_generation(async (project_path, setting) => {
        // 请求校验先于工程读取，防止目录选择期间切换工程后生成错误的内容。
        if (!is_json_record(request)) {
          throw new Error("Invalid generation request");
        }
        const input = request;
        if (
          input.project_path !== project_path ||
          (input.output_directory !== undefined && typeof input.output_directory !== "string")
        ) {
          throw new Error("Invalid project or output directory");
        }
        const revisions = input.expected_section_revisions;
        if (
          !is_json_record(revisions) ||
          typeof revisions.files !== "number" ||
          !Number.isSafeInteger(revisions.files) ||
          revisions.files < 0
        )
          throw new AppError("request.validation_failed");
        await this.write_store.check_section_revisions(project_path, { files: revisions.files }, [
          "files",
        ]);
        return this.write_files(project_path, setting, {
          paths: this.resolve_output_paths(project_path, setting, input.output_directory),
        });
      }, true),
    );
  }

  /** CLI 保留既有目录布局，跳过需 Agent 处理的通用写回。 */
  public async generate_files_to_directory(
    output_dir: string,
  ): Promise<TranslationFileGenerationResult> {
    return this.runtime_gate.run_project_write(() =>
      this.run_generation(
        (project_path, setting) =>
          this.write_files(project_path, setting, {
            paths: {
              translated_path: path.resolve(output_dir),
              bilingual_path: path.resolve(output_dir, "bilingual"),
            },
          }),
        false,
      ),
    );
  }

  /** 工作材料与可交付产物分开存放，交付前由 Agent 核对完整集合。 */
  public async generate_staging_files(
    output_dir: string,
    options?: GenerateFilesOptions,
  ): Promise<TranslationFileGenerationResult> {
    return this.runtime_gate.run_agent_project_write(() =>
      this.run_generation(
        (project_path, setting) =>
          this.write_files(
            project_path,
            setting,
            {
              paths: {
                translated_path: path.resolve(output_dir, "translated"),
                bilingual_path: path.resolve(output_dir, "bilingual"),
              },
              writeback_path: path.resolve(output_dir, "writeback"),
            },
            options,
          ),
        false,
      ),
    );
  }

  /** 只查询交付位置，目录创建留给实际写入者。 */
  public read_output_paths(directory?: string): TranslationOutputPaths {
    return this.resolve_output_paths(
      this.project_path,
      this.app_setting_service.read_setting(),
      directory,
    );
  }

  /** GUI 与 Agent 共用设置解释和命名规则，只计算路径，不占用目录。 */
  private resolve_output_paths(
    project_path: string,
    setting: JsonRecord,
    directory?: string,
  ): TranslationOutputPaths {
    const config = normalize_setting_snapshot(setting);
    const output_directory =
      directory ??
      (config.translation_save_mode === "FIXED"
        ? config.translation_fixed_path
        : path.dirname(project_path));
    if (!path.isAbsolute(output_directory)) throw new Error("Invalid project or output directory");
    if (!this.native_fs.stat(output_directory).isDirectory())
      throw new Error("Output path is not a directory");
    return {
      manual: directory === undefined && config.translation_save_mode === "MANUAL",
      ...this.build_generation_paths(project_path, output_directory, config.app_language),
    };
  }

  /** 各入口共用生成结果与错误归属，日志保留原始原因和调用栈。 */
  private async run_generation(
    write: (project_path: string, setting: JsonRecord) => Promise<TranslationFileGenerationResult>,
    open_output_folder: boolean,
  ): Promise<TranslationFileGenerationResult> {
    const setting = this.app_setting_service.read_setting();
    const config = normalize_setting_snapshot(setting);
    this.log_manager?.info(this.generation_log_text(config, "app.translation_export.log.started"), {
      source: FILE_GENERATION_LOG_SOURCE,
      console_group_end: false,
    });
    try {
      const project_path = this.project_path;
      const result = await write(project_path, setting);
      this.log_manager?.info(
        `${this.generation_log_text(config, "app.translation_export.log.succeeded")}\n${result.output_path}`,
        { source: FILE_GENERATION_LOG_SOURCE },
      );
      if (open_output_folder) await this.open_output_folder(config, result.output_path);
      return result;
    } catch (error) {
      this.log_manager?.error(
        {
          kind: "text",
          text: `${this.generation_log_text(config, "app.translation_export.log.failed")}\n${error instanceof Error ? error.message : String(error)}`,
        },
        {
          source: FILE_GENERATION_LOG_SOURCE,
          error,
        },
      );
      throw is_app_error(error)
        ? error
        : new AppError("translation.generation_failed", { cause: error });
    }
  }

  /** 格式调度按各自类型选择资产。 */
  private async write_files(
    project_path: string,
    setting: JsonRecord,
    target: GenerationTarget,
    options?: GenerateFilesOptions,
  ): Promise<TranslationFileGenerationResult> {
    const meta = await this.database.get_all_meta(project_path);
    const config = build_project_execution_settings(setting, read_project_language_settings(meta));
    const all_assets = await this.database.get_all_asset_records(project_path);
    const excluded_files = all_assets
      .filter(
        (asset) =>
          target.writeback_path === undefined && requires_agent_generation(asset.file_type),
      )
      .map((asset) => asset.path);
    const excluded = new Set(excluded_files);
    const assets = all_assets.filter((asset) => !excluded.has(asset.path));
    if (all_assets.length > 0 && assets.length === 0)
      throw new AppError("project.no_files", {
        public_details: { reason: "no_generatable_files", excluded_files },
      });
    if (assets.length === 0) throw new AppError("project.no_files");
    // 重复译文填充只修改导出副本。
    const included = new Set(assets.map((asset) => asset.path));
    const items = (await this.database.get_all_items(project_path))
      .map((item) => create_item(item))
      .filter((item) => included.has(item.file_path));
    this.fill_duplicated_translations(items);
    const { paths, writeback_path } = target;
    const writeback_files = assets
      .filter((asset) => requires_agent_generation(asset.file_type))
      .map((asset) => asset.path);
    this.native_fs.make_dir(paths.translated_path);
    if (writeback_path === undefined) this.native_fs.make_dir(paths.bilingual_path);
    const format_service = new FileFormatService(
      this.game_directory_operations,
      {
        target_language: config.target_language,
        fonts_directory: this.fonts_directory,
        ...options,
      },
      this.native_fs,
    );
    const reports = await format_service.write_items(items, {
      paths,
      asset_reader: (file_path) => this.database.read_asset_content(project_path, file_path),
      source_files: assets,
      ...(writeback_path === undefined ? {} : { writeback_path }),
    });
    return {
      accepted: true,
      output_path: paths.translated_path,
      bilingual_output_path: paths.bilingual_path,
      excluded_files,
      ...(reports.length === 0 ? {} : { renpy_tl_reports: reports }),
      ...(writeback_path === undefined || writeback_files.length === 0
        ? {}
        : {
            writeback: {
              input_path: writeback_path,
              files: writeback_files,
            },
          }),
    };
  }

  /**
   * 译文生成成功后的宿主附加动作不能推翻译文已经写出的事实
   */
  private async open_output_folder(config: SettingSnapshot, output_path: string): Promise<void> {
    if (!config.output_folder_open_on_finish) {
      return;
    }
    try {
      await this.output_folder_opener(output_path);
    } catch (error) {
      this.log_manager?.error(
        this.generation_log_text(config, "app.translation_export.log.open_output_folder_failed"),
        { source: FILE_GENERATION_LOG_SOURCE, error },
      );
    }
  }

  /**
   * 译文生成目录若已存在则加时间戳，避免覆盖用户已有译文目录
   */
  private build_generation_paths(
    project_path: string,
    output_directory: string,
    app_language: AppLanguage,
  ): GeneratedFilePaths {
    const text = create_text_resolver(resolve_app_locale(app_language));
    const translated_suffix = text("app.translation_export.directory.translated");
    const bilingual_suffix = text("app.translation_export.directory.bilingual");
    const stem = path.parse(project_path).name;
    const translated_base = `${stem}_${translated_suffix}`;
    const bilingual_base = `${stem}_${bilingual_suffix}`;
    let suffix = "";
    let index = 0;
    let timestamp = ""; // 同一次生成的重名候选共用时间戳，后续冲突只递增编号。
    while (
      this.native_fs.exists(path.join(output_directory, `${translated_base}${suffix}`)) ||
      this.native_fs.exists(path.join(output_directory, `${bilingual_base}${suffix}`))
    ) {
      if (suffix === "") suffix = timestamp = this.timestamp_suffix();
      else suffix = `${timestamp}_${++index}`;
    }
    return {
      translated_path: path.join(output_directory, `${translated_base}${suffix}`),
      bilingual_path: path.join(output_directory, `${bilingual_base}${suffix}`),
    };
  }

  /**
   * `DUPLICATED` 条目复用组内首个已完成译文。
   */
  private fill_duplicated_translations(items: Item[]): void {
    const translations = new Map<string, Item>(); // 条目按数据库 ID 顺序读取，首个成果即组内最小 ID。
    for (const item of items) {
      if (item.status !== "PROCESSED") {
        continue;
      }
      const key = build_project_item_duplicate_key(item);
      if (!translations.has(key)) translations.set(key, item);
    }
    for (const item of items) {
      if (item.status !== "DUPLICATED") {
        continue;
      }
      const translation = translations.get(build_project_item_duplicate_key(item));
      if (translation === undefined) {
        continue;
      }
      item.dst = translation.dst;
      item.name_dst = translation.name_dst;
      item.status = "PROCESSED";
    }
  }

  /**
   * 时间戳使用固定译文生成目录后缀格式
   */
  private timestamp_suffix(): string {
    const now = new Date();
    const pad = (value: number): string => value.toString().padStart(2, "0");
    return `_${now.getFullYear().toString()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
      now.getHours(),
    )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  }

  /**
   * 译文生成日志文案跟随应用语言，保持文件写回路径和既有译文生成提示一致
   */
  private generation_log_text(config: SettingSnapshot, key: LocaleKey): string {
    return format_i18n_message(resolve_app_locale(config.app_language), key);
  }
}
