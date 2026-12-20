import { Type, type Static } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { ITEM_STATUSES } from "../../../domain/item";
import type { BatchTaskResult, BatchTaskStopSource } from "../../../domain/batch-task";
import { BatchTaskCompletionError } from "../../batch-task/batch-task-runtime";
import { TRANSLATION_TARGETS_MAX_BYTES } from "../workspace/translation-target-file";
import {
  define_agent_tool,
  agent_tool_result,
  AgentToolError,
  normalize_agent_tool_error,
} from "../tool-definition";

/** 供应商要求根 Schema 为普通对象，字段组合在实际调用时校验。 */
const BATCH_ITEM_TRANSLATION_SCHEMA = Type.Object(
  {
    // `Integer` 会让 SDK 将小数截断成另一个合法 ID。
    item_ids: Type.Optional(
      Type.Array(Type.Number({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 }), {
        minItems: 1,
        description: "少量已知条目的 `item_id` 列表",
      }),
    ),
    targets_file: Type.Optional(
      Type.String({
        minLength: 1,
        description: "脚本筛选的目标清单路径，例如 `work/targets.json`",
      }),
    ),
    item_statuses: Type.Optional(
      Type.Array(Type.Enum(ITEM_STATUSES), { minItems: 1, description: "允许翻译的条目状态" }),
    ),
    thinking_downgrade: Type.Optional(
      Type.Boolean({ description: "默认降低思考等级。供应商明确拒绝降级时设为 `false` 重试。" }),
    ),
  },
  { additionalProperties: false },
);
type BatchTranslationToolSelection = Omit<
  Static<typeof BATCH_ITEM_TRANSLATION_SCHEMA>,
  "thinking_downgrade"
>;

/** 模型可见的单次调用回执，字段名使用模型易读的业务词。 */
type AgentBatchTranslationResult = Readonly<{
  status: BatchTaskResult["status"];
  stop_source?: BatchTaskStopSource;
  items: Readonly<{ total: number; succeeded: number; failed: number; unfinished: number }> | null;
  usage: Readonly<{
    elapsed_seconds: number;
    input_tokens: number;
    reasoning_tokens: number;
    output_tokens: number;
    total_tokens: number;
  }> | null;
}>;

/** 模型回执只表达本次调用，正常与失败回执共用统计口径。 */
function format_batch_translation_result(result: BatchTaskResult): AgentBatchTranslationResult {
  const { status, stop_source, progress } = result;
  const outcome = { status, ...(stop_source === undefined ? {} : { stop_source }) };
  if (progress === null) return { ...outcome, items: null, usage: null };
  const { total, succeeded, failed, time, input_tokens, reasoning_tokens, output_tokens } =
    progress;
  return {
    ...outcome,
    items: { total, succeeded, failed, unfinished: total - succeeded - failed },
    usage: {
      elapsed_seconds: time,
      input_tokens,
      reasoning_tokens,
      output_tokens,
      total_tokens: input_tokens + reasoning_tokens + output_tokens,
    },
  };
}

/** 等待批译提交与资源收尾，对话中只返回本次调用的摘要。 */
export function create_agent_batch_item_translation_tool(
  run: (
    request: BatchTranslationToolSelection,
    thinking_downgrade: boolean,
    signal: AbortSignal,
  ) => Promise<BatchTaskResult>,
): ToolRegistration {
  return define_agent_tool({
    name: "batch_item_translation",
    description: [
      "批量翻译当前工程的 `items`，逐批提交成功译文。失败条目保持原状。",
      "",
      "### 选择目标",
      "",
      "- 至少提供 `item_ids`、`targets_file`、`item_statuses` 之一。前两者互斥。",
      '- 单独传 `item_statuses` 时按状态选择全工程条目。与 ID 或清单合用时取交集。只翻译待译条目时传 `["NONE"]`。',
      "- 省略 `item_statuses` 会翻译所选范围内的全部条目，包括已完成、已排除和已跳过的条目。",
      "",
      "### 目标清单",
      "",
      `- 用 \`workspace_run\` 在当前工作区 \`work/\` 下写入 UTF-8 JSON，传相对路径，文件上限 ${TRANSLATION_TARGETS_MAX_BYTES / 1024 / 1024} MiB。`,
      '- 格式示例 `{"target_language":"ZH","items":[{"item_id":1,"fp":"ab12"}]}`。从 `project_meta` 原样复制目标语言，从 `items` 原样复制每个目标的 ID 和指纹。列表不能为空，同一 ID 的指纹必须一致。',
      "- 筛选状态前核对整份清单。目标缺失、指纹或语言变化时返回 `data.revision_conflict`，不发出翻译请求。用 `workspace_run` 读取最新快照并重新筛选。",
      "",
      "### 结算与恢复",
      "",
      "- `status` 为 `done`（已结算）或 `stopped`（已停止）。按 `items` 中的 `total`、`succeeded`、`failed` 和 `unfinished` 核对结果。下次 `workspace_run` 自动刷新工程快照。",
      "- `usage` 含 `elapsed_seconds`、`input_tokens`、`reasoning_tokens`、`output_tokens`、`total_tokens`。尚无进度时 `items` 和 `usage` 为 `null`。",
      "- `stop_source` 区分 `user`、`parent` 和 `shutdown`。用户停止任一批量工具后，本轮不得再调用 `batch_item_translation` 或 `batch_llm_request`。",
      "- 工具出错时，回执含 `code`、原因和已有的结算数据。遇到 `runtime.busy` 时，等待当前工程的写入或翻译结束后再发起，或告知用户。",
    ].join("\n"),
    parameters: BATCH_ITEM_TRANSLATION_SCHEMA,
    executionMode: "sequential",
    execute: async ({ thinking_downgrade = true, ...request }, _api, context) => {
      const { item_ids, targets_file, item_statuses } = request;
      if (item_ids && targets_file !== undefined)
        throw new AgentToolError({
          code: "request.validation_failed",
          reason: "conflicting_target_parameters",
        });
      if (!item_ids && !item_statuses && targets_file === undefined)
        throw new AgentToolError({
          code: "request.validation_failed",
          reason: "missing_target_parameters",
        });
      try {
        return agent_tool_result(
          format_batch_translation_result(
            await run(
              request,
              thinking_downgrade,
              context.abortSignal ?? new AbortController().signal, // 宿主未提供取消信号时使用不会触发的信号
            ),
          ),
        );
      } catch (error) {
        if (error instanceof BatchTaskCompletionError) {
          const failure = normalize_agent_tool_error(error.cause);
          // 错误回执本身表达失败，`status` 留给原因的公开详情，例如供应商 HTTP 状态。
          const { status: _status, ...summary } = format_batch_translation_result(error.result);
          throw new AgentToolError({ ...failure.details, ...summary }, error, failure.severity);
        }
        throw error;
      }
    },
  });
}
