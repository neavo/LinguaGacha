import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type { AgentApprovalMode } from "../../../domain/setting";
import type { AgentPendingWriteSummary } from "../../../shared/agent";
import { define_agent_tool, agent_tool_result } from "../tool-definition";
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
      "把工作区 `changes/` 中的全部变更清单作为一个批次提交到工程。批次分两种：",
      "",
      "- 内容批次：条目、提示词、质量规则和工程知识。先完成检查，再按审批模式请求审批，实际变化只有工程知识时不请求审批。通过检查的记录在同一事务中提交，被拒绝的记录列入 `rejected`。事务失败时全部回滚。",
      "- 文件批次：`changes/files/` 中有任何记录时按文件批次处理，无法解析的行也算。文件批次不能包含其他变更。任一记录被拒绝时，整批都不提交。",
      "",
      "### 回执",
      "",
      "|`status`|含义|",
      "|---|---|",
      "|`applied`|有实际变化，无拒绝|",
      "|`partial`|内容批次有实际变化，也有拒绝|",
      "|`rejected`|无实际变化，有拒绝|",
      "|`unchanged`|内容批次无实际变化，无拒绝|",
      "",
      "`applied` 按对象类型汇总实际生效的变化：",
      "- `applied.files.created`：按新增记录汇总 `files`、`items`、继承填充数 `inherited`、争议组 `contested` 和解析失败资产 `parse_failed`（原稿已保存但文本解析失败）",
      "- `applied.files.replaced`：按替换记录汇总 `file_path`、`source_path`、稳定身份保留数 `preserved`、普通继承填充数 `inherited` 和争议组 `contested`",
      "- 上述两者的 `contested: number[][]` 仅列出票选继承存在多种旧译文的条目组（组内条目的 `src` 与可见 `name_src` 相同），无争议时为空数组。回执不附候选译文，按组内 ID 读取最新条目与上下文判断，需要修正时通过条目更新另行提交",
      "",
      "|拒绝原因|含义|",
      "|---|---|",
      "|`invalid_change`|记录不符合 system 的 `<workspace_contract>`、存在文件路径冲突，或文件批次混入了其他变更|",
      "|`fp_mismatch`|工程对象或文件清单在快照后已变化。重新读取目标，再按当前事实准备变更|",
      "|`target_missing`|目标对象不存在|",
      "|`merge_conflict`|同批记录对同一对象、同一 `source_path` 或同一显式目标路径重复或冲突|",
      "|`dependency_conflict`|依赖的删除未被接受|",
      "|`source_failed`|来源识别、准备或替换校验失败|",
      "",
      "### 恢复",
      "",
      "- `destroyed` 为 `true` 时，数据快照和变更清单已清空，`work/**` 保留。下次 `workspace_run` 会重建快照，继续前基于新快照重新准备变更。",
      "- `destroyed` 为 `false` 时变更清单保留：内容批次重试前只留未成功记录；文件批次按 `rejected` 修正后重提整批。",
      "- 文件批次的每条拒绝记录均含 `line` 与 `reason`；路径冲突另附 `conflicts`（每组含冲突路径点 `conflict` 与参与文件 `files`）。",
      "- `directory_changes` 列出来源准备已改动的目录，出现在回执或错误的 `public_details.source_operation` 中。工程未提交时，这些目录也已经改变。",
      "- 错误码 `data.committed_sync_failed` 表示工程已提交，后续同步失败。文件批次的 `source_operation.saved_assets` 给出已保存的新增资产数。先用 `workspace_run` 核对当前工程，不直接重提原批次。",
      "- 错误码 `runtime.busy` 表示当前工程正有其他写入或批量翻译进行，不要反复盲目重试，待空闲后再提交或告知用户。",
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
