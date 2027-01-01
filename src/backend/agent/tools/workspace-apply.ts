import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { agent_tool_result, define_agent_tool } from "../tool-definition";
import { AGENT_WORKSPACE_RUNTIME_POLICY } from "../workspace/runtime/policy";
import type { AgentWorkspacePort } from "../workspace/service";

const RECEIPT_KIB = AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes / 1024; // 内联回执配额（KiB）

/** 提交工作区中已准备的工程变更清单，并返回生效结果与最新分区修订。 */
export function create_agent_workspace_apply_tool(
  workspace: Pick<AgentWorkspacePort, "apply_workspace">,
): ToolRegistration {
  return define_agent_tool({
    name: "workspace_apply",
    description: [
      "把工作区 `changes/` 中的全部变更清单作为一个批次提交到工程。",
      "",
      "### 批次分类",
      "",
      "|批次类型|触发条件与允许范围|校验与提交语义|",
      "|---|---|---|",
      "|内容批次|仅含 `items`、`prompts`、`quality_rules`、`knowledge` 或四类质量规则条目（`glossary`、`text_preserve`、`pre_replacement`、`post_replacement`）|在单次事务内校验并提交合法记录，被拒记录入 `rejected`；事务失败时整批回滚|",
      "|文件批次|`changes/files/` 有任意记录（含坏行）即触发；仅可附带 `knowledge` 更新，不得混入其余内容变更|整批前置校验无拒绝后才准备来源并提交；任一记录被拒时整批不提交|",
      "",
      "### 回执结构",
      "",
      "|字段|说明|",
      "|---|---|",
      "|`status`|`applied`（有生效且无拒绝）、`partial`（内容批次部分生效、部分拒绝）、`rejected`（无生效且有拒绝）、`unchanged`（无变化且无拒绝）|",
      "|`applied`|仅列出实际生效的变更|",
      "|`rejected`|被拒记录数组：含 `scope`（四类质量规则条目统一归入 `quality` 并附 `kind`）、`op`、`reason`，按类型附带 `id`、`line`、`file_path`、`source_path`、`path`、`message` 及路径冲突数组 `conflicts`|",
      "|`cleared`|存在任一实际生效写入或外部漂移（`fp_mismatch`、`target_missing`）时为 `true` 并清空 `changes/`；否则为 `false` 保留原清单|",
      "|`revisions`|提交后各工程分区（`files`、`items`、`proofreading`、`quality`、`prompts`、`knowledge`）的最新修订|",
      "",
      `- 完整回执超过 ${RECEIPT_KIB} KiB 时返回有界摘要并标记 \`truncated: true\`；附带 \`receipt_file\`（工作区相对路径）时，可用 \`workspace_run\` 读取完整 JSON。`,
      "- 截断回执含被拒记录时顶层附 `rejected_total`，`rejected[]` 按错误模式聚合（频次降序，每条附 `count` 表示同类条数）；超长文本与文件明细按预算裁剪。",
      "",
      "### `applied` 字段",
      "",
      "- **内容批次**：`knowledge: { updated }`、`items: { updated }`、`prompts: { updated: PromptKind[] }`、`quality.<规则类>: { created, updated, deleted }`、`quality_rules`（实际变更补丁）。",
      "- **文件批次**含 `files: { created, replaced, updated, deleted }`，可附带 `knowledge: { updated }`。",
      "  - `created[]`：`source_path`、`files`、`items`、继承填充数 `inherited`、争议组 `contested: number[][]`、解析失败资产 `parse_failed`（原稿已保存但文本解析失败）。",
      "  - `replaced[]`：`file_path`、`source_path`、稳定身份保留数 `preserved`、普通继承填充数 `inherited`、争议组 `contested: number[][]`。",
      "  - `contested` 仅列票选继承存在多种旧译文的同原文条目组（无争议为空数组），回执不附候选译文，须按 ID 读取最新条目与上下文判断后另行更新。",
      "",
      "### 拒绝原因（`rejected[].reason`）",
      "",
      "|拒绝原因|含义|",
      "|---|---|",
      "|`invalid_change`|记录不符合 `<workspace_contract>`、未发生外部漂移但指纹或目标无效、存在文件路径冲突，或文件批次混入不允许的内容变更|",
      "|`fp_mismatch`|对应工程分区在快照后发生外部变化导致指纹失配（触发 `cleared: true`）|",
      "|`target_missing`|对应工程分区发生外部变化后目标对象已不存在（触发 `cleared: true`）|",
      "|`merge_conflict`|同批记录对同一对象、同一 `source_path` 或同一显式目标路径重复或字段冲突|",
      "|`dependency_conflict`|同批新增或更新依赖删除旧重复规则，但该删除未被接受|",
      "|`source_failed`|来源识别、准备或替换校验失败|",
      "",
      "### 恢复指引",
      "",
      "- `cleared: true` 时，用 `workspace_run` 读取最新快照，复用 `work/` 中的材料，只重写尚未生效的变更。",
      "- `cleared: false` 时，直接修正 `changes/` 中保留的清单后重试。",
      "- **`directory_changes`**：出现在回执顶层或错误回执的 `source_operation.directory_changes` 中，列出已改动的磁盘目录；即使工程未提交，这些目录副作用也已生效。",
      "- **`data.committed_sync_failed`**：工程已提交但后续同步失败（文件批次错误回执的 `source_operation.saved_assets` 给出已保存资产数）；先用 `workspace_run` 核对现状，不要直接重提原批次。",
      "- **`runtime.busy`**：当前工程正有其他写入或批量翻译进行，待空闲后再提交或告知用户。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async (_params, _api, context) => {
      context.abortSignal?.throwIfAborted();
      return agent_tool_result(await workspace.apply_workspace());
    },
  });
}
