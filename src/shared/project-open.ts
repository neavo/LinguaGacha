import { is_json_record } from "../domain/json";
import { parse_app_version } from "./app-version";

export type ProjectOpenRequest = {
  path: string;
  confirmed_target_app_version?: string; // 确认绑定具体版本，重试仍需重新检查工程。
  discard_temporary_project_id?: string; // 前端确认该打开周期的未命名工程草稿为空。
};

export type ProjectVersionConfirmation = {
  target_app_version: string;
  current_app_version: string;
};

/** 确认对象只消费后端规范版本，避免将错误详情中的任意值发回。 */
export function read_project_version_confirmation(
  value: unknown,
): ProjectVersionConfirmation | null {
  if (!is_json_record(value)) return null;
  const target = parse_app_version(value.target_app_version);
  const current = parse_app_version(value.current_app_version);
  if (
    !target ||
    !current ||
    target.value !== value.target_app_version ||
    current.value !== value.current_app_version
  )
    return null;
  return { target_app_version: target.value, current_app_version: current.value };
}
