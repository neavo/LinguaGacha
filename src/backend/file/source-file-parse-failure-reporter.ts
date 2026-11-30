import path from "node:path";
import type { SourceFileParseWarning } from "./file-format-types";

import type { LogWriter } from "../log/log-manager";
import * as AppErrors from "../../shared/error";
import { read_source_operation_result } from "../../shared/source-operation";

/** 来源级失败保留原始异常，日志据此记录完整原因链。 */
export type SourceFileFailure = Readonly<{
  source_path: string;
  file_path: string;
  error: unknown;
}>;

/** 失败回执保留已经完成的目录副作用，保存数量只取实际提交事实。 */
export function source_operation_error(
  error: unknown,
  directory_changes: readonly string[],
  saved_assets = 0,
): AppErrors.AppError {
  const original = AppErrors.is_app_error(error) ? error : null;
  const previous = read_source_operation_result(original?.public_details?.source_operation);
  return new AppErrors.AppError(original?.code ?? "file.io_failed", {
    cause: error,
    diagnostic_context: original?.diagnostic_context ?? {},
    public_details: {
      ...original?.public_details,
      // 新增和替换可分阶段准备，外层失败必须保留此前已发生的目录副作用。
      source_operation: {
        saved_assets: Math.max(saved_assets, previous?.saved_assets ?? 0),
        directory_changes: [
          ...new Set([...directory_changes, ...(previous?.directory_changes ?? [])]),
        ],
      },
    },
  });
}

/** 每个来源失败和每个局部遗漏各记一条日志，由操作拥有者调用一次。 */
export function log_source_file_diagnostics(args: {
  failures: readonly SourceFileFailure[];
  warnings: readonly SourceFileParseWarning[];
  log_manager: Pick<LogWriter, "warning"> | null;
  source: string;
}): void {
  const { log_manager, source } = args;
  if (log_manager === null) return;
  for (const failure of args.failures) {
    const error = normalize_source_file_parse_error(failure.error);
    log_manager.warning(path.basename(failure.source_path) + " - " + error.message, {
      source,
      error: failure.error,
      context: { source_path: failure.source_path, file_path: failure.file_path, code: error.code },
    });
  }
  for (const { error, ...warning } of args.warnings) {
    const location =
      warning.location ??
      warning.json_path?.reduce<string>(
        (result, part) => result + "[" + JSON.stringify(part) + "]",
        "$",
      ) ??
      "";
    const file = [warning.file_path, warning.internal_file_path].filter(Boolean).join("/");
    const message = warning.diagnostics
      .map((diagnostic) => {
        const position =
          diagnostic.line === null ? "" : ":" + diagnostic.line + ":" + diagnostic.column;
        return file + " " + location + position + " - " + diagnostic.message;
      })
      .join("\n");
    log_manager.warning(message, { source, error, context: { warning } });
  }
}

/**
 * 源文件解析失败保留具体原因，稳定错误码供程序分类。
 */
function normalize_source_file_parse_error(error: unknown): AppErrors.AppError {
  if (AppErrors.is_app_error(error)) {
    return error;
  }
  if (error instanceof SyntaxError) {
    return new AppErrors.AppError("file.parse_failed", { cause: error });
  }
  if (read_node_error_code(error) === "ENOENT") {
    return new AppErrors.AppError("file.not_found", { cause: error });
  }
  return new AppErrors.AppError("file.io_failed", { cause: error });
}

/**
 * Node 风格错误码只在 Backend 边界识别，避免格式处理器直接依赖具体异常类。
 */
function read_node_error_code(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "";
}
