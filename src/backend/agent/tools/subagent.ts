import { Type, type Static } from "typebox";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { AGENT_SUBAGENT_MAX_CONCURRENCY } from "../../../shared/agent-subagent";
import type { AgentSubagentToolResult } from "../agent-subagent";
import { agent_tool_result, AgentToolError, define_agent_tool } from "../tool-definition";

/** 模型可见的单一参数 Schema：强迫主控把独立上下文所需信息一次交代完整。 */
const SUBAGENT_SCHEMA = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      description: "完整任务指令：写清目标、范围、关键路径与预期回报；子代理看不到主对话历史",
    }),
  },
  { additionalProperties: false },
);

export type AgentSubagentInput = Static<typeof SUBAGENT_SCHEMA>; // 对外复用解析后的工具输入类型

/** 注册单一通用子代理工具：仅允许按用户或技能要求调用，支持同轮最多 4 路并行。 */
export function create_agent_subagent_tool(
  run: (
    prompt: string,
    api: ToolExecutionApi,
    signal: AbortSignal,
  ) => Promise<AgentSubagentToolResult>,
): ToolRegistration {
  return define_agent_tool({
    name: "subagent",
    executionMode: "parallel",
    description: [
      "派发一次性隔离上下文子代理完成子任务，等待其收尾后返回结论与专属目录路径。",
      "",
      "### 调用规则",
      "",
      "- **严禁自主决定调用**：仅在用户明确要求，或已加载技能流程明确要求调用 `subagent` 时允许使用。",
      `- **并发限制**：同轮最多并行 ${AGENT_SUBAGENT_MAX_CONCURRENCY} 个子代理（超出自动排队）；需要并发派发多个 \`subagent\` 时，**不要在同轮混调 \`workspace_run\` / \`workspace_apply\` 等串行工具**，否则整轮退化为串行。`,
      "- **独立上下文**：子代理看不到主对话或历史子代理记录，所有目标、路径与约束必须在 `prompt` 中交代完整。",
      "",
      "### 能力与边界",
      "",
      "- 仅开放 `read_skill` 与受限 `workspace_run`（只读快照/原稿、看图、`@lg/search`、`@lg/uv`、`@lg/npm`、只读 `@lg/project`），独占可写目录 `work/subagents/<id>/`。",
      "- 禁止写入 `.lg` 与 `changes/`、禁止联系用户、禁止嵌套调用 `subagent`；主控须核验结论与产物后再统一提交或交付。",
      "",
      "### 回执字段",
      "",
      "|字段|说明|",
      "|---|---|",
      "|`status`|`completed`（完成）、`turn_limit`（达轮次上限）、`failed`（失败，附 `error`）、`stopped`（已停止）|",
      "|`agent`|执行角色标识|",
      "|`work_dir`|专属工作目录（工作区相对路径）|",
      "|`result`|最终汇报正文；超长截断时标记 `truncated: true`，完整正文位于 `result_file`|",
    ].join("\n"),
    parameters: SUBAGENT_SCHEMA,
    execute: async (input, api, context) => {
      const prompt = input.prompt.trim();
      if (prompt === "") throw new AgentToolError({ code: "invalid_subagent_prompt" });
      const signal = context.abortSignal ?? new AbortController().signal; // SDK 缺省时回落永不取消信号
      signal.throwIfAborted();
      const outcome = await run(prompt, api, signal);
      return {
        ...agent_tool_result(outcome),
        ...(outcome.status === "failed" ? { isError: true } : {}),
      };
    },
  });
}
