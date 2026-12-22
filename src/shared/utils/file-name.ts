import { AppError, type AppErrorPublicDetails } from "../error";

const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** 单段名称可在各平台创建：非空、无分隔符与 Windows 非法字符、不以点或空格结尾、非设备名。 */
export function is_portable_file_name(name: string): boolean {
  return (
    name !== "" &&
    !/[\\/:<>"|?*\p{Cc}]/u.test(name) &&
    !/[. ]$/u.test(name) &&
    !RESERVED_NAME.test(name)
  );
}

/** 规范相对路径以正斜杠分段，每段都可在各平台创建。 */
export function is_portable_relative_path(value: string): boolean {
  return value.split("/").every(is_portable_file_name);
}

/** 新名称使用可跨平台管理的文件名；已有条目按磁盘事实定位。 */
export function validate_file_name(name: string, public_details: AppErrorPublicDetails = {}): void {
  if (!is_portable_file_name(name))
    throw new AppError("request.validation_failed", {
      message: "The file name contains invalid characters …",
      public_details,
    });
}

/** 首次尝试原名，重名时共用本地时间戳，秒内再次冲突只增加序号。 */
export function* output_name_suffixes(): Generator<string, never> {
  yield "";
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(pad).join("");
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join("");
  const timestamp = "_" + date + "_" + time;
  yield timestamp;
  for (let i = 1; ; i++) yield timestamp + "_" + i;
}
