import path from "node:path";

import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { default_native_fs } from "../../../native/native-fs";
import { AGENT_SKILL_MAIN_FILE } from "../../../shared/agent-skills";
import type { AgentSkillDefinition } from "../agent-skills";
import { define_agent_tool, AgentToolError, agent_tool_result } from "../tool-definition";
import { is_valid_skill_subpath } from "../workspace/runtime/module-resolution";

const SKILL_RESOURCE_PATH_INVALID = "skill.resource_path_invalid";
const SKILL_UNAVAILABLE = "skill.unavailable";
const SKILL_RESOURCE_NOT_FOUND = "skill.resource_not_found";

/** 按当前名称定位技能包，每次调用读取当前磁盘内容。 */
export function create_agent_read_skill_tool(
  get_skills: () => readonly AgentSkillDefinition[],
): ToolRegistration {
  return define_agent_tool({
    name: "read_skill",
    executionMode: "parallel",
    description: [
      "读取指定技能的主文档或包内参考文件，支持同轮并行调用：",
      "- `source`：当前生效包的来源（`builtin` 或 `user`），可用于确认用户技能是否已生效而非回退至内置包。",
      "- `content`：所读文件的正文。",
      '在 `workspace_run` 中加载技能脚本或资源时，JS 模块直接 `import ... from "@lg-skill/<技能名>/<相对路径>"`，Python 脚本或静态文件路径通过 `ws.skillPath(name, subpath)` 获取。',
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
      if (!is_valid_skill_subpath(resource_path)) throw failure(SKILL_RESOURCE_PATH_INVALID);
      const skill = get_skills().find((candidate) => candidate.name === params.name);
      if (skill === undefined) throw failure(SKILL_UNAVAILABLE);
      const target = path.join(path.dirname(skill.filePath), resource_path);
      let content: string;
      try {
        content = default_native_fs.read_text_file(target);
      } catch (error) {
        throw failure(SKILL_RESOURCE_NOT_FOUND, error); // 缺失、目录等文件系统错误统一视为资源缺失
      }
      return agent_tool_result({
        name: params.name,
        path: resource_path,
        source: skill.source,
        content,
      });
    },
  });
}
