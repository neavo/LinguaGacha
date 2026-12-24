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
        description: "自包含子任务指令。",
      }),
      {
        minItems: 1,
        description: "一次性整批提交的全部独立子任务指令（单任务传单元素数组）。",
      },
    ),
  },
  { additionalProperties: false },
);

/** 注册通用子代理工具：单次调用内按本轮模型并发上限滑动调度（不超过角色池容量），多次调用顺序排队以守住单工程并发上限。 */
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
      "并发委派隔离上下文子代理执行独立子任务，整批收尾后按输入顺序返回结果。",
      "",
      "### 调用与边界",
      "",
      "- **触发与提交**：仅当用户或已加载技能流程明确要求时调用，禁止自主调用；一次性提交全部独立任务，勿拆多次调用。",
      "- **自包含指令**：子代理看不到主对话与其他子代理记录；每条指令须写清目标、范围、深度、路径与回报要求，通用技能规则由子代理自行 `read_skill`，勿在指令中复述。",
      "- **权限边界**：子代理仅有 `read_skill` 与受限 `workspace_run`，只能写各自 `work_dir`，不可改工程、写外部路径、联系用户或再派子代理。",
      "- **收拢与重派**：主代理负责汇总产物并按需复验；仅全批均为 `failed` 时返回工具错误，部分失败仅重派失败项。",
      "",
      "### 回执结构",
      "",
      "返回 `{ results }`，下标与 `prompts` 一一对应：",
      "",
      "|字段|说明|",
      "|---|---|",
      "|`status`|`completed`、`turn_limit`（达轮次上限）、`failed`（附 `error`）、`stopped`|",
      "|`agent` / `work_dir`|执行角色标识、专属工作目录（工作区相对路径）|",
      "|`result`|汇报正文；超长截断时附 `truncated: true`，全文见 `result_file`|",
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
