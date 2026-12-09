import path from "node:path";

import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { resolve_overlay_locales, type Locale } from "../../../domain/app-language";
import {
  default_native_fs,
  is_not_found_error,
  is_within_directory,
} from "../../../native/native-fs";
import { AGENT_SKILL_LOCALES_DIR, AGENT_SKILL_MAIN_FILE } from "../../../shared/agent-skills";
import { agent_skill_base_url, type AgentSkillDefinition } from "../agent-skills";
import { define_agent_tool, AgentToolError, agent_tool_result } from "../tool-definition";

const SKILL_RESOURCE_PATH_INVALID = "skill.resource_path_invalid";
const SKILL_UNAVAILABLE = "skill.unavailable";
const SKILL_RESOURCE_NOT_FOUND = "skill.resource_not_found";

/** 按当前名称定位技能包，每次调用读取当前磁盘内容。 */
export function create_agent_read_skill_tool(
  get_skills: () => readonly AgentSkillDefinition[],
  get_locale: () => Locale = () => "zh-CN",
): ToolRegistration {
  return define_agent_tool({
    name: "read_skill",
    executionMode: "sequential",
    description: [
      "读取指定技能的正文或包内参考文件：",
      "- `content` 是所读文件的内容。",
      "- `base_url` 是以 `/` 结尾的技能包根目录 `file:` URL。",
      "在后续 `workspace_run` 脚本中，将返回的 `base_url` 值赋给同名变量，再用 `await import(new URL('scripts/example.mjs', base_url).href)` 加载技能脚本。",
    ].join("\n\n"),
    parameters: Type.Object(
      {
        name: Type.String({
          description: "要读取的技能名称。",
          minLength: 1,
        }),
        path: Type.Optional(
          Type.String({
            description: `技能包内的相对文件路径，使用 / 分隔，省略时读取 ${AGENT_SKILL_MAIN_FILE}。`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, _api, context) => {
      const signal = context.abortSignal;
      signal?.throwIfAborted();
      const resource_path = params.path ?? AGENT_SKILL_MAIN_FILE;
      const failure = (code: string, cause?: unknown) =>
        new AgentToolError({ code, name: params.name, path: resource_path }, cause);
      if (!is_skill_resource_path(resource_path)) throw failure(SKILL_RESOURCE_PATH_INVALID);
      const skill = get_skills().find((candidate) => candidate.name === params.name);
      if (skill === undefined) throw failure(SKILL_UNAVAILABLE);
      const target = resolve_skill_resource_path(
        skill.filePath,
        resource_path,
        get_locale(),
        failure,
      );
      let content: string;
      try {
        content = default_native_fs.read_text_file(target);
      } catch (error) {
        throw failure(SKILL_RESOURCE_NOT_FOUND, error); // 缺失、目录等文件系统错误统一视为资源缺失
      }
      return agent_tool_result({
        name: params.name,
        path: resource_path,
        content,
        base_url: agent_skill_base_url(skill.filePath),
      });
    },
  });
}

/** 仅 Markdown 资源按当前语言、en-US 与根目录顺序解析，并通过真实路径校验阻断符号链接越界。 */
function resolve_skill_resource_path(
  skill_file_path: string,
  resource_path: string,
  locale: Locale,
  failure: (code: string, cause?: unknown) => AgentToolError,
): string {
  const skill_root = path.dirname(skill_file_path);
  let real_skill_root: string;
  try {
    real_skill_root = default_native_fs.real_path(skill_root);
  } catch (error) {
    throw failure(SKILL_RESOURCE_NOT_FOUND, error);
  }
  const parts = resource_path.split("/");
  const overlays = resource_path.toLowerCase().endsWith(".md")
    ? resolve_overlay_locales(locale).map((overlay_locale) =>
        path.resolve(skill_root, AGENT_SKILL_LOCALES_DIR, overlay_locale, ...parts),
      )
    : [];
  for (const candidate of overlays) {
    let real_candidate: string;
    try {
      real_candidate = default_native_fs.real_path(candidate);
    } catch (error) {
      if (is_not_found_error(error)) continue;
      throw failure(SKILL_RESOURCE_NOT_FOUND, error);
    }
    if (!is_within_directory(real_skill_root, real_candidate)) {
      throw failure(SKILL_RESOURCE_PATH_INVALID);
    }
    try {
      if (default_native_fs.stat(real_candidate).isFile()) return real_candidate;
    } catch (error) {
      throw failure(SKILL_RESOURCE_NOT_FOUND, error);
    }
  }
  const fallback = path.resolve(skill_root, ...parts);
  let real_fallback: string;
  try {
    real_fallback = default_native_fs.real_path(fallback);
  } catch (error) {
    throw failure(SKILL_RESOURCE_NOT_FOUND, error);
  }
  if (!is_within_directory(real_skill_root, real_fallback)) {
    throw failure(SKILL_RESOURCE_PATH_INVALID);
  }
  return real_fallback;
}

/** 只接受已规范化的 POSIX 包内相对路径，使 `path` 的含义在各平台一致。 */
function is_skill_resource_path(resource_path: string): boolean {
  return !(
    resource_path === "" ||
    resource_path.includes("\\") ||
    path.posix.isAbsolute(resource_path) ||
    path.win32.isAbsolute(resource_path) ||
    resource_path === ".." ||
    resource_path.startsWith("../") ||
    path.posix.normalize(resource_path) !== resource_path
  );
}
