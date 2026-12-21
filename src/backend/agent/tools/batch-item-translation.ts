import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { ITEM_STATUSES, type ItemStatus } from "../../../domain/item";
import type { BatchTaskResult, BatchTaskStopSource } from "../../../domain/batch-task";
import { BatchTaskCompletionError } from "../../batch-task/batch-task-runtime";
import { TRANSLATION_TARGETS_MAX_BYTES } from "../workspace/translation-target-file";
import {
  define_agent_tool,
  agent_tool_result,
  AgentToolError,
  normalize_agent_tool_error,
} from "../tool-definition";

/** 供应商要求根 Schema 为普通对象，至少提供其一由调用时校验。 */
const BATCH_ITEM_TRANSLATION_SCHEMA = Type.Object(
  {
    targets_file: Type.Optional(
      Type.String({
        minLength: 1,
        description: "目标清单路径（当前工作区 `work/` 下的相对路径，例如 `work/targets.json`）",
      }),
    ),
    item_statuses: Type.Optional(
      Type.Array(Type.Enum(ITEM_STATUSES), {
        minItems: 1,
        description: '允许翻译的条目状态，仅翻译待译条目时传 `["NONE"]`',
      }),
    ),
    thinking_downgrade: Type.Optional(
      Type.Boolean({
        description: "默认 `true`，降低思考等级；供应商明确拒绝降级时设为 `false` 重试",
      }),
    ),
  },
  { additionalProperties: false },
);
/** 经调用前校验收窄后的目标选择，至少包含清单路径或状态筛选之一。 */
type BatchTranslationToolSelection =
  | Readonly<{ targets_file: string; item_statuses?: readonly ItemStatus[] }>
  | Readonly<{ targets_file?: undefined; item_statuses: readonly ItemStatus[] }>;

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
      "批量翻译当前工程的 `items`，逐批提交成功译文，失败条目保持原状。",
      "",
      "### 选择目标",
      "",
      "至少提供 `targets_file` 或 `item_statuses` 之一：",
      "",
      "|调用方式|目标范围|",
      "|---|---|",
      '|仅 `item_statuses`|按状态选择全工程条目；仅翻译待译条目时传 `["NONE"]`|',
      "|仅 `targets_file`|翻译清单中的全部条目（含已完成、已排除与已跳过条目）|",
      "|`targets_file` + `item_statuses`|从清单中筛选匹配状态的条目（取交集）|",
      "",
      "### 目标清单",
      "",
      `- 用 \`workspace_run\` 在 \`work/\` 下生成 JSON 文件并传入相对路径，上限 ${TRANSLATION_TARGETS_MAX_BYTES / 1024 / 1024} MiB。`,
      '- 格式：`{"target_language":"ZH","items":[{"item_id":1,"fp":"ab12"}]}`，其中 `target_language` 原样取自 `project_meta`，`item_id` 与 `fp` 原样取自 `items`；`items` 非空，同一 `item_id` 的 `fp` 须一致。',
      "- 状态过滤前先核对整份清单；任一目标缺失、指纹失配或目标语言变化时返回 `data.revision_conflict` 且不发请求，须用 `workspace_run` 读取最新快照后重新生成清单。",
      "",
      "### 回执与恢复",
      "",
      "|字段|说明|",
      "|---|---|",
      "|`status`|`done`（本批已结算，不代表全部成功）或 `stopped`（已停止）|",
      "|`stop_source`|仅停止时出现：`user`（用户停止）、`parent`（上层取消）、`shutdown`（环境关闭）|",
      "|`items`|条目统计：`total`、`succeeded`、`failed`、`unfinished`；尚无进度时为 `null`|",
      "|`usage`|消耗统计：`elapsed_seconds`、`input_tokens`、`reasoning_tokens`、`output_tokens`、`total_tokens`；尚无进度时为 `null`|",
      "",
      "- **错误回执**：异常终止时返回工具错误，顶层含错误 `code`、原因详情与已结算统计。",
      "- **并发与快照**：遇 `runtime.busy` 时等待当前写入或批译空闲后再试，或告知用户；下次 `workspace_run` 自动刷新工程快照。",
      "- **停止约束**：用户停止任一批量工具后，本轮不得再调用 `batch_item_translation` 或 `batch_llm_request`。",
    ].join("\n"),
    parameters: BATCH_ITEM_TRANSLATION_SCHEMA,
    executionMode: "sequential",
    execute: async ({ thinking_downgrade = true, targets_file, item_statuses }, _api, context) => {
      // 至少提供清单路径或状态筛选之一，避免空条件退化为全量重译。
      let selection: BatchTranslationToolSelection;
      if (targets_file !== undefined) {
        selection = { targets_file, ...(item_statuses === undefined ? {} : { item_statuses }) };
      } else if (item_statuses !== undefined) {
        selection = { item_statuses };
      } else {
        throw new AgentToolError({
          code: "request.validation_failed",
          reason: "missing_target_parameters",
        });
      }
      try {
        return agent_tool_result(
          format_batch_translation_result(
            await run(
              selection,
              thinking_downgrade,
              context.abortSignal ?? new AbortController().signal, // 宿主未提供取消信号时使用不会触发的信号。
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
