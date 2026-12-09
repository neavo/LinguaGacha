import path from "node:path";
import { resolve_overlay_locales, type Locale } from "../../domain/app-language";
import { default_native_fs, is_not_found_error, type NativeFs } from "../../native/native-fs";
import { AGENT_SKILL_LOCALES_DIR } from "../../shared/agent-skills";
import * as AppErrors from "../../shared/error";
import type { AppPathService } from "../app/app-path-service";

type AgentSystemPromptPaths = Pick<AppPathService, "get_agent_system_prompt_path">;
type AgentSystemPromptNativeFs = Pick<NativeFs, "read_text_file">;
const PERSONALITY_SLOT = "{{agent_personality}}";

/** 读取必需的内置 Agent system prompt；资源损坏时禁止无基础约束启动。 */
export function load_agent_system_prompt(
  paths: AgentSystemPromptPaths,
  native_fs: AgentSystemPromptNativeFs = default_native_fs,
  locale?: Locale,
): string {
  const prompt = load_localized_prompt(paths.get_agent_system_prompt_path(), native_fs, locale);
  if (prompt.split(PERSONALITY_SLOT).length !== 2) {
    throw new AppErrors.AppError("file.invalid_structure", {
      diagnostic_context: { reason: "invalid_agent_personality_slot" },
    });
  }
  return prompt;
}

/** 在模板原位插入正文；回调替换保留用户输入中的美元符号等字面内容。 */
export function insert_agent_personality(prompt: string, personality: string): string {
  return prompt.replace(PERSONALITY_SLOT, () => personality);
}

/** 默认角色与固定系统指令同属启动资源，用户覆盖值由应用配置持久化。 */
export function load_agent_personality(
  paths: AgentSystemPromptPaths,
  native_fs: AgentSystemPromptNativeFs = default_native_fs,
  locale?: Locale,
): string {
  return load_localized_prompt(
    path.join(path.dirname(paths.get_agent_system_prompt_path()), "personality.md"),
    native_fs,
    locale,
  );
}

/** 按目标语言、en-US 与根目录顺序解析本地化资源；仅 ENOENT 回退，结构损坏或其它 IO 错误立即失败。 */
function load_localized_prompt(
  base_file_path: string,
  native_fs: AgentSystemPromptNativeFs,
  locale?: Locale,
): string {
  const directory = path.dirname(base_file_path);
  const file_name = path.basename(base_file_path);
  const overlays =
    locale === undefined
      ? []
      : resolve_overlay_locales(locale).map((overlay_locale) =>
          path.join(directory, AGENT_SKILL_LOCALES_DIR, overlay_locale, file_name),
        );
  for (const candidate of overlays) {
    try {
      return load_prompt(candidate, native_fs);
    } catch (error) {
      if (
        error instanceof AppErrors.AppError &&
        error.code === "file.io_failed" &&
        is_not_found_error(error.cause)
      ) {
        continue;
      }
      throw error;
    }
  }
  return load_prompt(base_file_path, native_fs);
}

/** 默认人格和系统模板共用资源校验，读取失败保留路径与原始异常。 */
function load_prompt(file_path: string, native_fs: AgentSystemPromptNativeFs): string {
  let system_prompt: string;
  try {
    system_prompt = native_fs.read_text_file(file_path).trim();
  } catch (error) {
    throw new AppErrors.AppError("file.io_failed", {
      cause: error,
      diagnostic_context: { reason: "agent_system_prompt_read_failed", path: file_path },
    });
  }
  if (system_prompt === "") {
    throw new AppErrors.AppError("file.invalid_structure", {
      diagnostic_context: { reason: "empty_agent_system_prompt", path: file_path },
    });
  }
  return system_prompt;
}
