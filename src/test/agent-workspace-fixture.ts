import type {
  AgentProcessOutput,
  AgentProcessOutputContent,
} from "../backend/agent/process-output";
import type { AgentWorkspaceExecution } from "../backend/agent/workspace/runtime/runner";

/** 应用侧测试只隔离进程执行，执行记录仍遵循真实公开形状。 */
export function workspace_execution(
  stdout: AgentProcessOutputContent = "",
  stderr: AgentProcessOutputContent = "",
): AgentWorkspaceExecution {
  return {
    scriptPath: "work/runs/test.mjs",
    exitCode: 0,
    signal: null,
    stdout: output_file(stdout, "work/runs/test.stdout.log"),
    stderr: output_file(stderr, "work/runs/test.stderr.log"),
  };
}

/** 假执行结果同样区分日志原文字节数与返回的结构化内容。 */
function output_file(content: AgentProcessOutputContent, path: string): AgentProcessOutput {
  return {
    path,
    bytes: Buffer.byteLength(typeof content === "string" ? content : JSON.stringify(content)),
    content,
  };
}
