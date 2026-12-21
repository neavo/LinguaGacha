import { Type, type Static } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  BatchRequestCompletionError,
  type BatchRequestSummary,
} from "../../batch-request/batch-request-service";
import { LLM_REQUEST_MAX_BYTES } from "../../llm/llm-request";
import {
  define_agent_tool,
  agent_tool_result,
  AgentToolError,
  normalize_agent_tool_error,
} from "../tool-definition";

/** `batch_llm_request` 工具参数 Schema。 */
const BATCH_LLM_REQUEST_SCHEMA = Type.Object(
  {
    // 命中专用纯文本翻译模型时由解析层自动回退主控，避免收到图像或自定义协议失败。
    model_usage: Type.Enum(["agent", "batch_translation", "media"], {
      description:
        "模型用途：`agent` 当前主控模型、`batch_translation` 翻译子模型（命中专用纯文本翻译模型时自动回退主控）、`media` 音视频子模型",
    }),
    thinking_downgrade: Type.Optional(
      Type.Boolean({
        description: "默认设为 `false`，即保持思考等级，任务简单时设为 `true` 以降费提速",
      }),
    ),
    request_file: Type.String({
      minLength: 1,
      description: "请求清单 JSON 路径，支持工作区相对路径或绝对路径",
    }),
  },
  { additionalProperties: false },
);
type BatchLlmRequestInput = Static<typeof BATCH_LLM_REQUEST_SCHEMA>;

/** 等待整批结果写入工作区，只把摘要送回对话。 */
export function create_agent_batch_llm_request_tool(
  run: (input: BatchLlmRequestInput, signal: AbortSignal) => Promise<BatchRequestSummary>,
): ToolRegistration {
  return define_agent_tool({
    name: "batch_llm_request",
    executionMode: "sequential",
    description: [
      "批量执行独立 LLM 请求，结果写入当前对话工作区，不修改工程数据。",
      "",
      "### 使用前提",
      "",
      "- **严禁自行决定调用本工具**：仅当用户明确要求，或已加载技能流程明确要求调用 `batch_llm_request` 时允许使用。",
      "- **禁止越界复用**：不得借本工具并发处理常规对话、自由探索、摘要审校，或替代 `batch_item_translation` 执行工程条目翻译。",
      "- **完全独立上下文**：每条请求不附带工具、技能、工程知识与对话历史，全部上下文须由输入文件提供。",
      "",
      "### 清单与输入格式",
      "",
      `- 用 \`workspace_run\` 生成清单与输入文件；单个 JSON 文件不超过 ${LLM_REQUEST_MAX_BYTES / 1_000_000} MB。`,
      '- 清单格式：`{"format":"messages","requests":[{"id":"001","input_file":"inputs/001.json"}]}`；`requests` 非空，每项 `id` 为唯一非空字符串。',
      "- 路径基准：`request_file` 相对当前工作区，`input_file` 相对清单所在目录，两者均支持绝对路径。",
      '- 输入文件格式：`{"messages":[{"role":"user","content":"..."}]}`；`messages` 非空，角色仅限 `system`、`user`。',
      "- `system.content` 仅支持字符串；`user.content` 支持字符串或非空内容块数组：",
      '  - 文本块：`{"type":"text","text":"提示词"}`',
      '  - 媒体块：`{"type":"image|audio|video","mime_type":"<type>/<subtype>","data":"原始字节的 Base64"}`',
      "",
      "### 回执与结果文件",
      "",
      "工具等待整批收尾后返回摘要（顶层包含 `run_id`、`total`、`succeeded`、`failed`、`unfinished` 及以下字段）：",
      "",
      "|字段|说明|",
      "|---|---|",
      "|`status`|`done`（本批已结算，不代表全部成功）或 `stopped`（已停止）|",
      "|`stop_source`|仅停止时出现：`user`（用户停止）、`parent`（上层取消）、`shutdown`（环境关闭）|",
      "|`usage`|进度、耗时与已知 Token 用量（可能为 `null`），`usage_complete` 标记统计是否完整|",
      "|`result_file`|结果索引相对当前工作区的 POSIX 路径（如 `work/batch-requests/<run_id>/result.json`）|",
      "",
      '- **结果索引文件**（`result.json`）：包含本批摘要字段及 `requests: [{ id, status: "succeeded" | "failed" | "unfinished", result_file: string | null }]`。',
      "- **逐项结果文件**：路径相对 `result.json` 所在目录（未完成项为 `null`），正文在 `response.text` 与 `response.thinking`，失败原因在 `error`。",
      "- **工程副本续聊**：早期历史回执中的 `result_file` 可能指向源工程绝对路径；读取历史结果应按 `run_id` 定位当前工作区的 `work/batch-requests/<run_id>/result.json`，不存在时如实提示材料缺失。",
      "- **错误回执**：批次异常终止时返回工具错误（`isError: true`），顶层包含错误 `code`、原因详情及已结算摘要字段。",
      "",
      "### 停止与续跑",
      "",
      "- 批次出错或停止时，已完成项的结果仍保留，续跑时只重发失败或未完成项。",
      "- 用户停止任一批量工具后，本轮不得再调用 `batch_llm_request` 或 `batch_item_translation`。",
    ].join("\n"),
    parameters: BATCH_LLM_REQUEST_SCHEMA,
    execute: async (input, _api, context) => {
      // 部分推理端遇到未锚定的 `pattern` 会拒绝整轮请求，因此在这里判空，保留路径原文。
      if (input.request_file.trim() === "") {
        throw new AgentToolError({ code: "invalid_request_file" });
      }
      try {
        return agent_tool_result(
          await run(input, context.abortSignal ?? new AbortController().signal),
        );
      } catch (error) {
        if (!(error instanceof BatchRequestCompletionError)) throw error;
        const failure = normalize_agent_tool_error(error.cause);
        const { status: _status, ...summary } = error.summary; // 保留原始错误的 HTTP `status`。
        throw new AgentToolError({ ...failure.details, ...summary }, error, failure.severity);
      }
    },
  });
}
