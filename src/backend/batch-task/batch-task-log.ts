import type { ModelConfig } from "../../domain/model";
import type { LogError } from "../../shared/error";
import type { TextResolver } from "../../shared/i18n";
import type { LogWriter } from "../log/log-manager";

type BatchTaskStartModel = Pick<ModelConfig, "provider_name" | "protocol" | "api_url" | "model_id">; // 启动日志所需的最小强类型模型字段

/** 一条记录写完接口信息，避免并发启动时拆散。 */
export function log_batch_task_start(
  log: Pick<LogWriter, "append">,
  source: string,
  model: BatchTaskStartModel,
  t: TextResolver,
): void {
  const rows = [
    `${t("app.log.provider")} - ${model.provider_name}`,
    `${t("app.log.api_type")} - ${model.protocol}`,
    `${t("app.log.api_url")} - ${model.api_url}`,
    `${t("app.log.model_id")} - ${model.model_id}`,
  ];
  log.append({
    level: "info",
    source,
    content: rows.join("\n"),
  });
}

/** 可读正文保持单行，完整异常仍保存在日志详情中。 */
export function log_batch_request_failure(
  log: Pick<LogWriter, "append">,
  source: string,
  error: LogError,
  t: TextResolver,
): void {
  log.append({
    level: "warning",
    source,
    error,
    content: {
      kind: "text",
      text: t("app.log.request_failed", { ERROR: error.message }),
    },
  });
}
