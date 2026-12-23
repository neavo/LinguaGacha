import { Type } from "typebox";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { AGENT_SUBAGENT_MAX_CONCURRENCY } from "../../../shared/agent-subagent";
import type { AgentSubagentToolResult } from "../agent-subagent";
import { agent_tool_result, AgentToolError, define_agent_tool } from "../tool-definition";

/** 模型可见的单一参数 Schema：要求主控在 `prompt` 中一次交代完整上下文。 */
const SUBAGENT_SCHEMA = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      description: "独立完整的任务指令：写清目标、范围、路径、约束与预期回报。",
    }),
  },
  { additionalProperties: false },
);

/** 注册通用子代理工具：按用户或技能要求派发，单工程最多 4 路并行。 */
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
      "派发一次性隔离上下文子代理完成子任务，等待收尾后返回结论与专属目录。",
      "",
      "### 调用规则",
      "",
      "- **禁止自主调用**：仅在用户或已加载技能明确要求时使用。",
      `- **并发上限**：单工程同时最多运行 ${AGENT_SUBAGENT_MAX_CONCURRENCY} 个子代理；超限直接返回 \`subagent_concurrency_limit\` 错误，须分批派发。`,
      "- **并行约束**：同轮并行派发多个 `subagent` 时，勿混调 `workspace_run`、`workspace_apply` 等串行工具，否则整轮退化为串行。",
      "- **上下文隔离**：子代理看不到主对话与其他子代理记录，须在 `prompt` 中一次写全目标、路径、约束和回报要求。",
      "",
      "### 能力与边界",
      "",
      "- **可用能力**：`read_skill` 与受限 `workspace_run`（只读快照与原稿、看图、`@lg/search`、`@lg/uv`、`@lg/npm`、只读 `@lg/project`），仅可写入专属目录 `work_dir`。",
      "- **禁止事项**：不可写 `.lg` 与 `changes/`、不可联系用户、不可嵌套调用 `subagent`；主控须核验结论与产物后再提交或交付。",
      "",
      "### 回执字段",
      "",
      "|字段|说明|",
      "|---|---|",
      "|`status`|`completed`（完成）、`turn_limit`（达轮次上限）、`failed`（失败，附 `error`）、`stopped`（已停止）|",
      "|`agent`|执行角色标识|",
      "|`work_dir`|专属工作目录（工作区相对路径）|",
      "|`result`|汇报正文；超长截断时附 `truncated: true`，完整正文见 `result_file`|",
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
