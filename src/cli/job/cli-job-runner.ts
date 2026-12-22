import path from "node:path";
import type { AgentService } from "../../backend/agent/agent-service";
import type { BackendServices } from "../../backend/bootstrap/backend-services";
import { resolve_game_source_input } from "../../backend/file/shared/game/source-input";
import { encode_quality_rule_entries } from "../../backend/quality/quality-rule-file-io";
import { resolve_app_locale } from "../../domain/app-language";
import { read_json_record } from "../../domain/json";
import { default_native_fs as fs } from "../../native/native-fs";
import { format_agent_translation_request } from "../../shared/agent-input-steps";
import { create_text_resolver, format_i18n_message } from "../../shared/i18n";
import type { TranslationOutputPaths } from "../../shared/translation-generation";
import { output_name_suffixes } from "../../shared/utils/file-name";
import { write_stderr } from "../cli-output";
import type { CLICommandOptions } from "../cli-parser";
import type { CLIJsonStatusReporter, CLIResult } from "../cli-status-reporter";

/** 一次无人值守翻译只持有本次脚本取得的交付路径和已落盘的结果。 */
export class CLIJob {
  public readonly result: CLIResult = { outputs: [] };
  private readonly candidates = new Set<string>();

  /** 在创建临时目录或输出目录之前检查来源并提醒备份。 */
  public constructor(private readonly command: CLICommandOptions) {
    const { inputPath, outputDir } = command;
    // 原生游戏既能从目录导入，也能从可执行文件定位到同一目录。
    const game = resolve_game_source_input(inputPath, fs);
    if (!game && !fs.stat(inputPath).isFile())
      throw new Error(`Expected a file or directory: ${inputPath}`);
    if (fs.exists(outputDir) && !fs.stat(outputDir).isDirectory())
      throw new Error(`Output path is not a directory: ${outputDir}`);
    if (game)
      write_stderr(
        `${format_i18n_message("zh-CN", "app.game_backup_warning")} | ${format_i18n_message("en-US", "app.game_backup_warning")}`,
      );
  }

  /** `getOutputPaths` 只返回尚未占用的目录。保留重试时取得的各组候选，排除其他位置。 */
  public readonly record_output_paths = ({
    translated_path,
    bilingual_path,
  }: TranslationOutputPaths): void => {
    for (const candidate of [translated_path, bilingual_path]) {
      if (
        fs.to_identity_path(path.dirname(candidate)) === fs.to_identity_path(this.command.outputDir)
      )
        this.candidates.add(candidate);
    }
  };

  /** 临时工程随独占的后端一起关闭，避免普通 GUI 关闭流程吞掉卸载故障。 */
  public async run(
    services: BackendServices<AgentService>,
    root: string,
    reporter: CLIJsonStatusReporter,
    signal: AbortSignal,
  ): Promise<void> {
    const { inputPath, outputDir, sourceLanguage, targetLanguage } = this.command;
    signal.throwIfAborted();
    fs.make_dir(outputDir);
    const stem =
      services.lifecycle
        .get_default_project_name({ source_paths: [inputPath] })
        .project_name.replace(/[\\/:*?"<>|]/gu, "_") || "project";
    // 单次任务的配置只在内存中生效，沿用模型、技能和默认预设。
    services.app.settings.update_app_settings({
      translation_save_mode: "FIXED",
      translation_fixed_path: outputDir,
      output_folder_open_on_finish: false,
    });
    const created = await services.create_project({
      path: path.join(root, stem + ".lg"),
      source_paths: [],
      languages: { source_language: sourceLanguage, target_language: targetLanguage },
    });
    const project = services.projects.require(read_json_record(created.project).projectId);
    if (!project.agent) throw new Error("CLI Agent runtime is unavailable.");
    const locale = resolve_app_locale(services.app.settings.read_app_language());
    const { text } = format_agent_translation_request(create_text_resolver(locale), [inputPath]);
    const unsubscribe = project.batchTasks.subscribe((_snapshot, changes) => {
      for (const task of changes) reporter.emit_batch_progress(task);
    });
    try {
      const run = await project.agent.run_unattended(text, signal);
      this.result.usage = run.usage;
      this.result.outputs = [...this.candidates].filter(has_output_file);
      signal.throwIfAborted();
      if (run.status !== "success")
        throw run.error ?? new Error(`Agent translation ${run.status}.`);
      if (!this.result.outputs.length)
        throw new Error("Agent finished without generating any output files.");
      const { qualityRule } = project.quality.rules.query({ rule_type: "glossary" });
      this.result.glossary = write_glossary(
        outputDir,
        stem,
        encode_quality_rule_entries(qualityRule.entries).json,
      );
    } finally {
      unsubscribe();
    }
  }
}

/** 空目录和链接不能证明译文已交付。只需找到第一个实体文件。 */
function has_output_file(directory: string): boolean {
  if (!fs.exists(directory) || !fs.lstat(directory).isDirectory()) return false;
  return fs
    .read_dirents(directory)
    .some(
      (entry) =>
        entry.isFile() ||
        (entry.isDirectory() && has_output_file(path.join(directory, entry.name))),
    );
}

/** 先排他占用名称，避免并发任务在检查和写入之间覆盖另一份术语表。 */
function write_glossary(directory: string, stem: string, json: string): string {
  const suffixes = output_name_suffixes();
  for (;;) {
    const file = path.join(directory, `${stem}_glossary${suffixes.next().value}.json`);
    try {
      fs.create_file_exclusive(file);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
      throw error;
    }
    try {
      fs.write_file_sync(file, json);
      return file;
    } catch (error) {
      try {
        fs.unlink(file, { force: true });
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "Failed to write and remove the incomplete glossary.",
          { cause: error },
        );
      }
      throw error;
    }
  }
}
