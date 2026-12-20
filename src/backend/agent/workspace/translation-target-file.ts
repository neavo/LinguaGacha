import path from "node:path";
import { Type } from "typebox";
import type {
  BatchTranslationTarget,
  BatchTranslationTargetSnapshot,
} from "../../../domain/batch-translation";
import { check_schema } from "../../../domain/check-schema";
import type { NativeFs } from "../../../native/native-fs";
import { AppError, is_app_error } from "../../../shared/error";
import { is_agent_cancellation } from "../tool-definition";
import { is_inside_path } from "./file-access";
import { AGENT_WORKSPACE_WORK_ROOT } from "./runtime/policy";
import { AGENT_WORKSPACE_FP_SCHEMA } from "./schema";
import { workspace_validation_error } from "./snapshot";

export const TRANSLATION_TARGETS_MAX_BYTES = 32 * 1024 * 1024; // 工具说明与文件读取共用上限。

/** 清单只引用 `items` 的身份与指纹，译文和状态由批译启动时的工程提供。 */
const TARGET_FILE_SCHEMA = Type.Object(
  {
    target_language: Type.String({ pattern: "\\S" }),
    items: Type.Array(
      Type.Object(
        {
          item_id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          fp: AGENT_WORKSPACE_FP_SCHEMA,
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
);

/** 限定当前对话的 `work/` 入口及真实路径，避免目录链接把读取引向其他工程。 */
async function read_target_bytes(
  fs: NativeFs,
  workspace: string,
  file: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const relative = file.replaceAll("\\", "/");
  const root = path.join(workspace, AGENT_WORKSPACE_WORK_ROOT);
  const target = path.resolve(workspace, relative);
  if (
    !relative.startsWith(`${AGENT_WORKSPACE_WORK_ROOT}/`) ||
    !is_inside_path(root, target) ||
    target === root
  )
    throw workspace_validation_error("invalid_targets_file");

  try {
    const [real_root, real_target] = await Promise.all([
      fs.real_path_async(root),
      fs.real_path_async(target),
    ]);
    if (!is_inside_path(real_root, real_target))
      throw workspace_validation_error("invalid_targets_file");

    // 打开前排除目录和管道，读取完成后以实际字节数复核大小。
    const invalid_file = () =>
      new AppError("file.invalid_structure", {
        message: "Expected a regular targets_file within the size limit.",
        public_details: { action: "workspace_run", max_bytes: TRANSLATION_TARGETS_MAX_BYTES },
      });
    const stat = await fs.stat_async(real_target);
    if (!stat.isFile() || stat.size > TRANSLATION_TARGETS_MAX_BYTES) throw invalid_file();
    await using handle = await fs.open_file(real_target, "r");
    const bytes = await handle.readFile({ signal });
    if (bytes.byteLength > TRANSLATION_TARGETS_MAX_BYTES) throw invalid_file();
    return bytes;
  } catch (cause) {
    if (is_agent_cancellation(cause, signal) || is_app_error(cause)) throw cause;
    const missing = cause instanceof Error && "code" in cause && cause.code === "ENOENT";
    throw new AppError(missing ? "file.not_found" : "file.io_failed", {
      cause,
      public_details: { action: "workspace_run" },
    });
  }
}

/** 只解析一次清单。同一 ID 的指纹必须一致，保留首次出现的顺序。 */
export async function read_translation_target_file(
  fs: NativeFs,
  workspace: string,
  file: string,
  signal: AbortSignal,
): Promise<BatchTranslationTargetSnapshot> {
  const bytes = await read_target_bytes(fs, workspace, file, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (cause) {
    throw new AppError("file.parse_failed", { cause, public_details: { action: "workspace_run" } });
  }
  if (!check_schema(TARGET_FILE_SCHEMA, parsed))
    throw new AppError("file.invalid_structure", {
      message: "Expected target_language and a non-empty items array of { item_id, fp }.",
      public_details: { action: "workspace_run" },
    });

  const by_id = new Map<number, BatchTranslationTarget>(); // 在工作区内一次去重，后续只传不可变快照。
  for (const item of parsed.items) {
    const previous = by_id.get(item.item_id);
    if (previous === undefined) by_id.set(item.item_id, Object.freeze(item));
    else if (previous.fp !== item.fp)
      throw new AppError("request.validation_failed", {
        public_details: {
          action: "workspace_run",
          reason: "conflicting_target_fp",
          item_id: item.item_id,
        },
      });
  }
  return Object.freeze({
    target_language: parsed.target_language,
    items: Object.freeze([...by_id.values()]),
  });
}
