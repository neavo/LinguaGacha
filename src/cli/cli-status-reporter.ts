import type { BatchTaskSnapshot } from "../domain/batch-task";
import type {
  AgentChatEvent,
  AgentEntry,
  AgentRunOutputSnapshot,
  AgentUsageSnapshot,
} from "../shared/agent";
import { format_diagnostic_value, is_app_error } from "../shared/error";
import { JsonTool } from "../shared/utils/json-tool";
import type { CLICommandOptions } from "./cli-parser";

const BATCH_INTERVAL_MS = 500; // 中间计数与脚本输出保持相同刷新频率，状态切换立即发布。

export type CLIResult = {
  outputs: string[];
  glossary?: string;
  usage?: AgentUsageSnapshot;
};

/** 将同一临时工程的会话增量和批次变化写入 JSONL。 */
export class CLIJsonStatusReporter {
  private readonly entries = new Map<string, AgentEntry["status"]>(); // 快照重放不得重复输出已结算条目。
  // 同类批次可并行，按 `run_id` 保存各自上次发布的计数和时间。
  private readonly batches = new Map<string, { status: string; counts: string; at: number }>();
  private phase: string | null = null; // 阶段清空也要通知调用方。
  private readonly last_lines = new Map<string, string>(); // 按工具条目各自去重连续输出的末行。
  private summary?: string; // 单次任务最后一段可见正文，同时用于终态摘要。

  /** 所有事件从同一份启动参数读取命令名，写入端负责追加换行。 */
  public constructor(
    private readonly write_line: (line: string) => void,
    private readonly options: CLICommandOptions,
  ) {}

  /** 宿主受理任务后只公开对应的输入，配置路径留在进程内。 */
  public emit_started(): void {
    const { options } = this;
    this.write({
      type: "started",
      ...(options.command === "translate"
        ? { input: options.inputPath }
        : { prompt: options.prompt }),
      output_dir: options.outputDir,
      target_language: options.targetLanguage,
    });
  }

  /** 重建快照与普通增量共用正文、工具和进度的去重规则。 */
  public emit_agent_event(event: AgentChatEvent): void {
    if (event.type === "snapshot_seed") {
      for (const entry of event.snapshot.entries) this.emit_entry(entry);
      this.emit_phase(event.snapshot.doing);
      this.emit_script_output(event.snapshot.runOutput);
      return;
    }
    for (const change of event.changes) {
      if (change.type === "entry_upsert") this.emit_entry(change.entry);
      else if (change.type === "doing") this.emit_phase(change.doing);
      else if (change.type === "run_output") this.emit_script_output(change.runOutput);
    }
  }

  /** 同类批次可以并行，独立合并中间进度，保留停止和失败等终态。 */
  public emit_batch_progress({ kind, status, progress, run_id }: BatchTaskSnapshot): void {
    const terminal = status === "done" || status === "stopped" || status === "error";
    if (!progress && !terminal) return;
    const total = progress?.total ?? 0;
    const completed = progress?.succeeded ?? 0;
    const failed = progress?.failed ?? 0;
    const counts = `${total}/${completed}/${failed}`;
    const last = this.batches.get(run_id);
    const at = performance.now();
    if (last?.status === status && (last.counts === counts || at - last.at < BATCH_INTERVAL_MS))
      return;
    if (terminal) this.batches.delete(run_id);
    else this.batches.set(run_id, { status, counts, at });
    this.write({
      type: "progress",
      kind: "batch",
      batch_kind: kind,
      run_id,
      status,
      stats: {
        total,
        completed,
        failed,
        pending: total - completed - failed,
        percent: total ? (completed / total) * 100 : 0,
      },
    });
  }

  /** 收尾失败也保留已经写出的路径，方便调用方回收成果。 */
  public emit_finished(result: CLIResult, failures: readonly unknown[]): void {
    const error = failures.length === 0 ? undefined : format_finished_error(failures);
    this.write({
      type: "finished",
      status: error ? "error" : "done",
      ...result,
      summary: this.summary,
      error,
    });
  }

  /** 正文只发终稿。瞬间完成的工具可能只有终帧，先补发携带输入的开始事件。 */
  private emit_entry(entry: AgentEntry): void {
    if (entry.kind === "user_message") return;
    const { id, status } = entry;
    const previous = this.entries.get(id);
    if (previous === status || (previous !== undefined && previous !== "running")) return;
    this.entries.set(id, status);
    if (entry.kind === "assistant_message") {
      if (status === "running") return;
      const text = entry.parts
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!text) return;
      this.summary = text;
      this.write({ type: "assistant", id, status, text });
    } else if (entry.kind === "tool_call") {
      const tool = { type: "tool", id, tool_name: entry.toolName };
      if (previous === undefined) this.write({ ...tool, status: "running", input: entry.input });
      if (status !== "running")
        this.write({
          ...tool,
          status,
          output: entry.output ?? [],
          duration_ms: entry.endedAt === null ? undefined : entry.endedAt - entry.createdAt,
        });
    } else {
      this.write({ type: "progress", kind: "compaction", entry_id: id, status });
    }
  }

  /** 只在阶段切换时报告进度。 */
  private emit_phase(phase: string | null): void {
    if (phase === this.phase) return;
    this.phase = phase;
    this.write({ type: "progress", kind: "phase", phase });
  }

  /** 脚本监视器已定时采样，按条目各自去重并支持并发脚本分别上报。 */
  private emit_script_output(outputs: AgentRunOutputSnapshot): void {
    const active = new Set<string>();
    for (const output of Object.values(outputs)) {
      const line = output.line.trim();
      if (!line) continue;
      active.add(output.entryId);
      if (this.last_lines.get(output.entryId) === line) continue;
      this.last_lines.set(output.entryId, line);
      this.write({ type: "progress", kind: "script_output", entry_id: output.entryId, line });
    }
    for (const entryId of this.last_lines.keys()) {
      if (!active.has(entryId)) this.last_lines.delete(entryId);
    }
  }

  /** 公共字段与时间戳只在序列化边界添加。 */
  private write(event: Record<string, unknown>): void {
    this.write_line(
      JsonTool.stringifyStrict({
        ...event,
        command: this.options.command,
        timestamp: new Date().toISOString(),
      }),
    );
  }
}

/** 首个业务故障决定错误码，后续清理失败按发生顺序补入消息。 */
function format_finished_error(failures: readonly unknown[]) {
  const [first] = failures;
  const message = failures
    .map((error) =>
      error instanceof Error ? error.message : format_diagnostic_value(error, "unknown_error"),
    )
    .join("\n");
  return is_app_error(first) ? { code: first.code, message } : { message };
}
