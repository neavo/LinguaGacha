import { Type } from "typebox";
import { Check } from "typebox/value";

import type { AgentSystemSkillId } from "../../../shared/agent-skills";
import { create_schema_renderer } from "../workspace/schema-description";
import type { AgentWorkspaceRequestChannel } from "../workspace/runtime/request-channel";

const SYSTEM_SKILL_ID_SCHEMA = Type.Union([
  Type.Literal("personality"),
  Type.Literal("instruction"),
]); // 与 `AGENT_SYSTEM_SKILL_IDS` 对齐的字面量联合，保留 TypeBox 精确静态推导。

/** 校验工作区读取全局角色设定或自定义指令的 IPC 请求。 */
export const WORKSPACE_READ_SYSTEM_SKILL_REQUEST_SCHEMA = Type.Object(
  {
    kind: Type.Literal("read_system_skill"),
    id: SYSTEM_SKILL_ID_SCHEMA,
  },
  { additionalProperties: false },
);

/** 校验工作区写入全局角色设定或自定义指令的 IPC 请求。 */
export const WORKSPACE_WRITE_SYSTEM_SKILL_REQUEST_SCHEMA = Type.Object(
  {
    kind: Type.Literal("write_system_skill"),
    id: SYSTEM_SKILL_ID_SCHEMA,
    content: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

/** 主代理向工作区脚本开放的应用级系统设定读写端口，子代理不注入。 */
export type WorkspaceSystemSkillsPort = Readonly<{
  read: (id: AgentSystemSkillId) => string | Promise<string>;
  write: (id: AgentSystemSkillId, content: string | null) => Promise<void>;
}>;

/** 向主代理脚本声明全局角色设定与自定义指令的读写原语。 */
export function describe_system_skills(): string {
  const content = create_schema_renderer(new Map()).render(
    WORKSPACE_WRITE_SYSTEM_SKILL_REQUEST_SCHEMA.properties.content,
  );
  return [
    "/** 读取当前生效的全局角色设定正文（内置默认或用户覆盖，显式清空时为空串）。 */",
    "readPersonality(): Promise<string>;",
    '/** 写入全局角色设定：非空字符串覆盖，`""` 显式清空（不使用角色设定），`null` 重置回系统默认。 */',
    `writePersonality(content: ${content}): Promise<void>;`,
    "/** 读取当前生效的全局自定义指令正文（未设置时为空串）。 */",
    "readInstruction(): Promise<string>;",
    "/** 写入全局自定义指令：非空字符串覆盖，`null` 或空字符串清空。 */",
    `writeInstruction(content: ${content}): Promise<void>;`,
  ].join("\n");
}

/** 在工作区根脚本侧绑定系统设定读写 IPC，仅主代理运行时暴露。 */
export function bind_system_skills(channel: Pick<AgentWorkspaceRequestChannel, "call">) {
  return {
    readPersonality: (): Promise<string> =>
      channel.call({ kind: "read_system_skill", id: "personality" }),
    writePersonality: async (content: string | null): Promise<void> => {
      await channel.call({ kind: "write_system_skill", id: "personality", content });
    },
    readInstruction: (): Promise<string> =>
      channel.call({ kind: "read_system_skill", id: "instruction" }),
    writeInstruction: async (content: string | null): Promise<void> => {
      await channel.call({ kind: "write_system_skill", id: "instruction", content });
    },
  };
}

/** 父进程校验读取请求后返回当前生效正文；受限子代理未注入端口时直接拒绝。 */
export async function execute_read_system_skill_request(
  request: unknown,
  signal: AbortSignal,
  port: WorkspaceSystemSkillsPort | undefined,
): Promise<string> {
  signal.throwIfAborted();
  if (!Check(WORKSPACE_READ_SYSTEM_SKILL_REQUEST_SCHEMA, request))
    throw new Error("Invalid workspace system skill read request.");
  if (!port) throw new Error("Workspace system skills unavailable.");
  return await port.read(request.id);
}

/** 父进程校验写入请求后交由主代理受控端口落盘；受限子代理未注入端口时直接拒绝。 */
export async function execute_write_system_skill_request(
  request: unknown,
  signal: AbortSignal,
  port: WorkspaceSystemSkillsPort | undefined,
): Promise<null> {
  signal.throwIfAborted();
  if (!Check(WORKSPACE_WRITE_SYSTEM_SKILL_REQUEST_SCHEMA, request))
    throw new Error("Invalid workspace system skill write request.");
  if (!port) throw new Error("Workspace system skills unavailable.");
  await port.write(request.id, request.content);
  return null;
}
