import path from "node:path";
import type { AgentService } from "../backend/agent/agent-service";
import type { BackendServices } from "../backend/bootstrap/backend-services";
import { resolve_game_source_input } from "../backend/file/shared/game/source-input";
import { encode_quality_rule_entries } from "../backend/quality/quality-rule-file-io";
import { resolve_app_locale } from "../domain/app-language";
import { read_json_record } from "../domain/json";
import { ALL_LANGUAGE_CODE } from "../domain/language";
import { default_native_fs as fs } from "../native/native-fs";
import { format_agent_translation_request } from "../shared/agent-input-steps";
import { create_text_resolver, format_i18n_message } from "../shared/i18n";
import { PROJECT_FILE_EXTENSION } from "../shared/project/project-file";
import type { TranslationOutputPaths } from "../shared/translation-generation";
import { output_name_suffixes } from "../shared/utils/file-name";
import { write_stderr } from "./cli-output";
import type { CLICommandOptions } from "./cli-parser";
import type { CLIJsonStatusReporter, CLIResult } from "./cli-status-reporter";

const DEFAULT_PROJECT_NAME = "project"; // `run` 没有输入路径，翻译磁盘根目录时也取不到目录名。

/** 每个任务独立记录脚本申请的目录，收尾时只报告实际落盘的成果。 */
export class CLIJob {
  public readonly result: CLIResult = { outputs: [] }; // 清理失败时宿主仍需将已交付的路径写入终态。
  private readonly candidates = new Set<string>();

  /** 在启动宿主前完成路径检查，避免为无效请求创建目录或发出备份提醒。 */
  public constructor(private readonly options: CLICommandOptions) {
    const { outputDir } = options;
    if (fs.exists(outputDir) && !fs.stat(outputDir).isDirectory())
      throw new Error(`Output path is not a directory: ${outputDir}`);
    if (options.command === "run") return;

    const { inputPath } = options;
    if (resolve_game_source_input(inputPath, fs)) {
      write_stderr(
        `${format_i18n_message("zh-CN", "app.game_backup_warning")} | ${format_i18n_message("en-US", "app.game_backup_warning")}`,
      );
    } else if (!fs.stat(inputPath).isFile()) {
      throw new Error(`Expected a file or directory: ${inputPath}`);
    }
  }

  /** `getOutputPaths` 只返回尚未占用的目录。保留重试时取得的各组候选，排除其他位置。 */
  public readonly record_output_paths = ({
    translated_path,
    bilingual_path,
  }: TranslationOutputPaths): void => {
    const parent = fs.to_identity_path(this.options.outputDir);
    for (const candidate of [translated_path, bilingual_path]) {
      if (fs.to_identity_path(path.dirname(candidate)) === parent) this.candidates.add(candidate);
    }
  };

  /** 临时工程随独占的后端一起关闭，避免普通 GUI 关闭流程吞掉卸载故障。 */
  public async run(
    services: BackendServices<AgentService>,
    root: string,
    reporter: CLIJsonStatusReporter,
    signal: AbortSignal,
  ): Promise<void> {
    const { options } = this;
    const { outputDir, targetLanguage } = options;
    signal.throwIfAborted();
    fs.make_dir(outputDir);
    let stem = DEFAULT_PROJECT_NAME;
    let prompt: string;
    if (options.command === "translate") {
      const paths = [options.inputPath];
      const { project_name } = services.lifecycle.get_default_project_name({ source_paths: paths });
      stem = project_name.replace(/[\\/:*?"<>|]/gu, "_") || DEFAULT_PROJECT_NAME;
      const locale = resolve_app_locale(services.app.settings.read_app_language());
      prompt = format_agent_translation_request(create_text_resolver(locale), paths).text;
    } else {
      prompt = options.prompt;
    }

    // 单次任务的配置只在内存中生效，沿用模型、技能和默认预设。
    services.app.settings.update_app_settings({
      translation_save_mode: "FIXED",
      translation_fixed_path: outputDir,
      output_folder_open_on_finish: false,
    });
    const created = await services.create_project({
      path: path.join(root, stem + PROJECT_FILE_EXTENSION),
      source_paths: [], // 由 Agent 识别和导入素材，创建工程时不重复导入。
      // 素材可能混合多种语言，两种命令都关闭源语言预过滤。
      languages: { source_language: ALL_LANGUAGE_CODE, target_language: targetLanguage },
    });
    const project = services.projects.require(read_json_record(created.project).projectId);
    if (!project.agent) throw new Error("CLI Agent runtime is unavailable.");
    const unsubscribe = project.batchTasks.subscribe((_snapshot, changes) => {
      for (const task of changes) reporter.emit_batch_progress(task);
    });
    try {
      const run = await project.agent.run_unattended(prompt, signal);
      this.result.usage = run.usage;
      // 先收集产物，Agent 失败或任务中断时也能找回已写出的文件。
      this.result.outputs = [...this.candidates].filter(has_output_file);
      signal.throwIfAborted();
      if (run.status !== "success") throw run.error ?? new Error(`Agent run ${run.status}.`);
      if (options.command === "run") return; // 自定义任务可以只返回正文，导出由提示词决定。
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
