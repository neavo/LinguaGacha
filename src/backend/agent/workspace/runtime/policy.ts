/** 当前对话的工作材料目录，跨快照刷新和提交保留。 */
export const AGENT_WORKSPACE_WORK_ROOT = "work";

/** 宿主自动保存的执行文件集中于此，和 Agent 自行组织的脚本与材料分开。 */
export const AGENT_WORKSPACE_RUN_ROOT = `${AGENT_WORKSPACE_WORK_ROOT}/runs`;

/** 子代理各自独占的工作根目录，每只子代理使用其下独立子目录。 */
export const AGENT_WORKSPACE_SUBAGENTS_ROOT = `${AGENT_WORKSPACE_WORK_ROOT}/subagents`;

/** 模型说明与执行限制共同消费的 Workspace Runtime 权威。 */
export const AGENT_WORKSPACE_RUNTIME_POLICY = Object.freeze({
  defaultTimeoutSeconds: 180, // 覆盖绝大多数处理，超时且无法通过修改脚本解决时由 Agent 调大
  minTimeoutSeconds: 30, // 低于常见的环境准备耗时没有意义
  maxTimeoutSeconds: 3600, // 单次执行的时限上限，含环境准备时间
  // 两路分别限额，超限时各自平分头尾预览预算。
  inlineStdoutBytes: 16 * 1024,
  inlineStderrBytes: 8 * 1024,
  inlineApplyReceiptBytes: 16 * 1024, // apply 回执内联上限，超限时摘要返回并将完整回执落盘
});
