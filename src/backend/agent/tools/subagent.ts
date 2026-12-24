import { Type } from "typebox";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { AgentSubagentToolResult } from "../agent-subagent";
import { agent_tool_result, AgentToolError, define_agent_tool } from "../tool-definition";

/** 模型可见的参数 Schema：单次提交整批独立指令，宿主按并发槽滑动调度。 */
const SUBAGENT_SCHEMA = Type.Object(
  {
    prompts: Type.Array(
      Type.String({
        minLength: 1,
        description: "单只子代理的自包含任务指令。",
      }),
      {
        minItems: 1,
        description: "待并行委派的全部指令数组（单只传单元素数组，无需自行拆批）。",
      },
    ),
  },
  { additionalProperties: false },
);

/** 注册通用子代理工具：单次调用内按固定并发槽滑动调度，多次调用顺序排队以守住单工程并发上限。 */
export function create_agent_subagent_tool(
  run: (
    prompts: readonly string[],
    api: ToolExecutionApi,
    signal: AbortSignal,
  ) => Promise<AgentSubagentToolResult[]>,
): ToolRegistration {
  return define_agent_tool({
    name: "subagent",
    executionMode: "sequential",
    description: [
      "委派隔离上下文子代理并发完成一批独立子任务，宿主自动排队调度并等待整批收尾后返回结构化结果。",
      "",
      "### 调用规则",
      "",
      "- **触发条件**：仅当用户明确要求或已加载技能流程明确要求时调用，禁止自主决定调用。",
      "- **整批提交**：一次性提交全部独立任务，勿人工拆分多次调用。",
      "- **上下文自包含**：子代理看不到主对话与其他子代理记录，每条指令须一次写清目标、范围、深度边界、路径与回报要求；技能通用规则由子代理自行 `read_skill`，勿在指令中复述。",
      "",
      "### 能力与边界",
      "",
      "- **可用能力**：`read_skill` 与受限 `workspace_run`，可只读工程快照、原稿与主代理指定的 `work/` 文件，仅可写入各自专属目录 `work_dir`。",
      "- **禁止事项**：不可修改 `.lg` 与 `changes/`、不可联系用户、不可再派发子代理。",
      "- **收拢与重派**：由主代理汇总产物并按任务或技能要求决定是否复验；仅全批均为 `failed` 时返回工具错误，部分失败时仅重派失败项。",
      "",
      "### 回执结构",
      "",
      "返回 `{ results }`，数组下标与输入 `prompts` 一一对应：",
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
      // 在启动任何子会话前统一拒绝空数组或空白指令。
      const prompts = input.prompts.map((item) => item.trim());
      if (prompts.length < 1 || prompts.some((item) => item === "")) {
        throw new AgentToolError({ code: "invalid_subagent_prompt" });
      }
      const signal = context.abortSignal ?? new AbortController().signal; // SDK 缺省时回落永不取消信号
      signal.throwIfAborted();
      const results = await run(prompts, api, signal);
      // 部分成功或 `turn_limit` / `stopped` 交主代理局部回收，仅全批失败时置工具错误。
      const receipt = agent_tool_result({ results });
      return results.every((item) => item.status === "failed")
        ? { ...receipt, isError: true }
        : receipt;
    },
  });
}
