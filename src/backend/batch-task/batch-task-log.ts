import { read_json_string, type JsonRecord } from "../../domain/json";
import { read_model_connection } from "../../domain/model";
import type { LogError } from "../../shared/error";
import type { TextResolver } from "../../shared/i18n";
import type { LogWriter } from "../log/log-manager";

/** 一条记录写完接口信息，避免并发启动时拆散。 */
export function log_batch_task_start(
  log: Pick<LogWriter, "append">,
  source: string,
  model: JsonRecord,
  t: TextResolver,
): void {
  const rows = [
    `${t("app.log.provider")} - ${read_json_string(model["provider_name"]) || read_json_string(model["name"])}`,
    `${t("app.log.api_type")} - ${read_model_connection(model).protocol}`,
    `${t("app.log.api_url")} - ${read_json_string(model["api_url"])}`,
    `${t("app.log.model_id")} - ${read_json_string(model["model_id"])}`,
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
