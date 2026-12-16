import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type { AgentApprovalMode } from "../../../domain/setting";
import type { AgentPendingWriteSummary } from "../../../shared/agent";
import { agent_tool_result, define_agent_tool } from "../tool-definition";
import type { AgentWorkspacePort } from "../workspace/service";

/** `AgentService` 通过审批端口提供当前模式和用户决定。 */
export type AgentWorkspaceApprovalPort = {
  read_mode: () => AgentApprovalMode;
  wait_for_decision: (
    tool_call_id: string,
    summary: AgentPendingWriteSummary,
    signal: AbortSignal | undefined,
  ) => Promise<void>;
};

/** 按本批审批模式提交准备好的变更，等待审批和服务回执。 */
export function create_agent_workspace_apply_tool(options: {
  workspace: Pick<AgentWorkspacePort, "apply_workspace">;
  approval: AgentWorkspaceApprovalPort;
}): ToolRegistration {
  return define_agent_tool({
    name: "workspace_apply",
    description: [
      "把工作区 `changes/` 中的全部变更清单作为一个批次提交到工程。批次分为两类：",
      "",
      "- **内容批次**（条目、提示词、质量规则、工程知识）：先校验，再按审批模式请求审批（实际变化仅含工程知识时免审批）。合法记录在同一事务中提交，被拒记录列入 `rejected`；事务失败时整批回滚。",
      "- **文件批次**（`changes/files/` 有任意记录即触发，含坏行）：可同批附带免审批的 `knowledge` 更新，不得混入 `items`、`prompts`、`quality` 或 `quality_rules`；任一记录被拒时整批不提交。",
      "",
      "### 回执结构",
      "",
      "|字段|含义|",
      "|---|---|",
      "|`status`|`applied`（有生效且无拒绝）、`partial`（内容批次部分生效、部分拒绝）、`rejected`（无生效且有拒绝）、`unchanged`（无生效且无拒绝）|",
      "|`applied`|按对象类型汇总实际生效变化；文件批次含 `files.created`、`files.replaced` 及票选争议条目组 `contested: number[][]`|",
      "|`rejected`|被拒绝记录及定位信息（文件批次每条含 `line`、`reason`，路径冲突另附 `conflicts`）|",
      "|`cleared`|`true` 表示宿主已清空 `changes/`，下次 `workspace_run` 自动同步变动分区的快照；`false` 表示 `changes/` 原样保留|",
      "|`revisions`|提交后各工程分区（`files`、`items`、`proofreading`、`quality`、`prompts`、`knowledge`）的最新修订|",
      "",
      "`applied.files` 补充说明：",
      "- `created`：按新增记录汇总 `files`、`items`、继承填充数 `inherited`、争议组 `contested` 与解析失败资产 `parse_failed`（原稿已保存但文本解析失败）。",
      "- `replaced`：按替换记录汇总 `file_path`、`source_path`、稳定身份保留数 `preserved`、普通继承填充数 `inherited` 与争议组 `contested`。",
      "- `contested` 仅列票选继承存在多种旧译文的同原文条目组（无争议为空数组），回执不附候选译文，按 ID 读取最新条目与上下文判断后另行更新。",
      "",
      "|拒绝原因|含义|",
      "|---|---|",
      "|`invalid_change`|记录不符合 `<workspace_contract>`、未发生外部漂移但指纹/目标无效、存在文件路径冲突，或文件批次混入其他变更|",
      "|`fp_mismatch`|对应工程分区在快照后已发生变化，需先通过 `workspace_run` 读取最新快照再重新准备变更|",
      "|`target_missing`|目标对象在工程中已不存在|",
      "|`merge_conflict`|同批记录对同一对象、同一 `source_path` 或同一显式目标路径重复或冲突|",
      "|`dependency_conflict`|所依赖的同批删除未被接受|",
      "|`source_failed`|来源识别、准备或替换校验失败|",
      "",
      "### 恢复指引",
      "",
      "- `cleared: true`：变更清单已清空，`work/**` 与未变动的数据集快照继续保留；下次 `workspace_run` 会自动刷新已变动分区，基于新快照准备后续变更。",
      "- `cleared: false`：变更清单保留；内容批次修正未成功记录后重试，文件批次按 `rejected` 修正后重提整批。",
      "- `directory_changes`：出现在回执或错误的 `public_details.source_operation` 中，列出已改动的磁盘目录；即使工程未提交，这些目录副作用也已发生。",
      "- `data.committed_sync_failed`：工程已提交但后续同步失败（文件批次 `source_operation.saved_assets` 给出已保存资产数）；先用 `workspace_run` 核对现状，不要直接重提原批次。",
      "- `runtime.busy`：当前工程正有其他写入或批量翻译进行，待空闲后再提交或告知用户。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async (_params, api, context) => {
      const tool_call_id = api.callId;
      const signal = context.abortSignal;
      signal?.throwIfAborted();
      // 每批开始时确定审批方式，期间修改偏好只影响后续批次。
      const result = await options.workspace.apply_workspace(
        options.approval.read_mode() === "auto"
          ? undefined
          : async (summary) => {
              await options.approval.wait_for_decision(tool_call_id, summary, signal);
            },
      );
      return agent_tool_result(result);
    },
  });
}
