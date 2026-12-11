import { Type } from "typebox";
import { Check } from "typebox/value";

import { AGENT_DOING_TEXT_LIMIT, normalize_agent_doing } from "../../../shared/agent-doing";
import { create_schema_renderer } from "../workspace/schema-description";
import type { AgentWorkspaceRequestChannel } from "../workspace/runtime/request-channel";

/** Schema 校验跨进程请求形状，文本边界统一由共享规范化函数维护。 */
export const WORKSPACE_DOING_REQUEST_SCHEMA = Type.Object(
  {
    kind: Type.Literal("doing"),
    text: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

/** 参数声明与父进程校验共用 Schema，状态归当前会话持有。 */
export function describe_doing(): string {
  const text = create_schema_renderer(new Map()).render(
    WORKSPACE_DOING_REQUEST_SCHEMA.properties.text,
  );
  return [
    `/** 在界面上显示当前处理阶段（1–${AGENT_DOING_TEXT_LIMIT.toString()} 个字符），内容跨回合保留，处理结束时传入 \`null\` 清除。 */`,
    `setDoing(text: ${text}): Promise<void>;`,
  ].join("\n");
}

/** 等待宿主完成写入，后续脚本失败不回滚已生效的阶段。 */
export function bind_doing(channel: Pick<AgentWorkspaceRequestChannel, "call">) {
  return async (text: string | null): Promise<void> => {
    await channel.call({ kind: "doing", text });
  };
}

/** 父进程校验脚本输入后等待会话提交，成功回包无需等待整个程序退出。 */
export async function execute_doing_request(
  request: unknown,
  signal: AbortSignal,
  write: ((text: string | null) => Promise<void>) | undefined,
): Promise<null> {
  signal.throwIfAborted();
  if (!Check(WORKSPACE_DOING_REQUEST_SCHEMA, request))
    throw new Error("Invalid workspace doing request.");
  if (!write) throw new Error("Workspace doing unavailable.");
  await write(normalize_agent_doing(request.text));
  return null;
}
