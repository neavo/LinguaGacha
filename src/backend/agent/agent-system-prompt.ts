import path from "node:path";
import { default_native_fs, type NativeFs } from "../../native/native-fs";
import * as AppErrors from "../../shared/error";
import type { AppPathService } from "../app/app-path-service";

type AgentSystemPromptPaths = Pick<AppPathService, "get_agent_system_prompt_path">;
type AgentSystemPromptNativeFs = Pick<NativeFs, "read_text_file">;
const PERSONALITY_SLOT = "{{agent_personality}}"; // 主系统提示词中的角色设定槽位。
const INSTRUCTION_SLOT = "{{agent_instruction}}"; // 主系统提示词末尾的自定义指令槽位。
const PROMPT_SLOT_PATTERN = /\{\{agent_(personality|instruction)\}\}/g; // 单遍替换正则，防跨槽位干扰。

/** 读取必需的内置 Agent system prompt；资源损坏时禁止无基础约束启动。 */
export function load_agent_system_prompt(
  paths: AgentSystemPromptPaths,
  native_fs: AgentSystemPromptNativeFs = default_native_fs,
): string {
  const prompt = load_prompt(paths.get_agent_system_prompt_path(), native_fs);
  for (const [slot, reason] of [
    [PERSONALITY_SLOT, "invalid_agent_personality_slot"],
    [INSTRUCTION_SLOT, "invalid_agent_instruction_slot"],
  ] as const) {
    if (prompt.split(slot).length !== 2) {
      throw new AppErrors.AppError("file.invalid_structure", {
        diagnostic_context: { reason },
      });
    }
  }
  return prompt;
}

/** 单遍替换内置槽位，避免正文中的占位符或美元符号互相干扰；自定义指令为空时整段省略。 */
export function build_agent_system_prompt(
  prompt: string,
  personality: string,
  instruction: string,
): string {
  const trimmed_instruction = instruction.trim();
  const instruction_section =
    trimmed_instruction === "" ? "" : `# 自定义指令\n\n${trimmed_instruction}`; // 空白指令整段省略，避免空标题占上下文。
  return prompt
    .replace(PROMPT_SLOT_PATTERN, (_, key: "personality" | "instruction") =>
      key === "personality" ? personality : instruction_section,
    )
    .trimEnd();
}

/** 默认角色与固定系统指令同属启动资源，用户覆盖值由应用配置持久化。 */
export function load_agent_personality(
  paths: AgentSystemPromptPaths,
  native_fs: AgentSystemPromptNativeFs = default_native_fs,
): string {
  return load_prompt(
    path.join(path.dirname(paths.get_agent_system_prompt_path()), "personality.md"),
    native_fs,
  );
}

/** 子代理精简系统指令随内置资源一起加载，缺失或为空时阻止启动。 */
export function load_agent_subagent_prompt(
  paths: AgentSystemPromptPaths,
  native_fs: AgentSystemPromptNativeFs = default_native_fs,
): string {
  return load_prompt(
    path.join(path.dirname(paths.get_agent_system_prompt_path()), "subagent.md"),
    native_fs,
  );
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
