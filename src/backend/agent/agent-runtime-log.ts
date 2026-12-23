import type { LogAppendPayload, LogLevel } from "../../shared/log";
import { to_log_error, type LogErrorContextInput } from "../../shared/error";
import {
  uuidv7,
  type Message,
  type AssistantMessage,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { copyJson } from "@earendil-works/chord/json";
import { is_json_record, type JsonValue } from "../../domain/json";
import type { AgentAssistantMessagePart } from "../../shared/agent";
import type { AgentSubagentPersonaId } from "../../shared/agent-subagent";
import { JsonTool } from "../../shared/utils/json-tool";
import type { LogWriter } from "../log/log-manager";
import { project_assistant_message_parts, read_agent_tool_result_status } from "./agent-message";

export type AgentStopReason = "user" | "queue_send" | "reset" | "project_change" | "shutdown";
export type AgentLogStatus = "success" | "error" | "stopped";
type AgentLogEnd = {
  status: AgentLogStatus;
  stop_reason?: AgentStopReason;
  error?: unknown;
  level?: LogLevel;
};

/** 未调用 `fetch` 时仅记录模型标识。 */
export type AgentModelRequestInfo = {
  provider: string;
  protocol: string;
  model_id: string;
  request_bytes?: number;
  http_status?: number;
  ttfb_ms?: number; // 从发送到收到响应头或传输失败。
};

/** 日志消费已经观察到的执行事实，独立于 SDK 的公开事件适配与界面终态。 */
type AgentLogInput =
  | { type: "message_start"; message: Message }
  | {
      type: "message_end";
      message: Message;
      stop_reason?: AgentStopReason;
      request?: AgentModelRequestInfo;
    }
  | {
      type: "message_update";
      message: AssistantMessage;
    }
  | { type: "compaction_start"; reason: string; task_id: number }
  | ({
      type: "compaction_end";
      reason: string;
      task_id: number;
    } & Omit<AgentLogEnd, "status"> & { status: AgentLogStatus | "skipped" });

type AgentToolLogOutput =
  | { kind: "json"; value: JsonValue }
  | { kind: "content"; content: JsonValue[]; details?: JsonValue };

type AgentLogPart = AgentAssistantMessagePart | { kind: "image"; mime_type: string };

/** 操作起止使用 UTC ISO 时间，日志写入时间另由 LogManager 生成。 */
type AgentLogTiming = { started_at: string; ended_at: string };

/** 可重试性由错误决定，只有剩余预算允许重试时才有退避时间。 */
type AgentModelRequestFailure = AgentModelRequestInfo &
  AgentLogTiming & {
    operation: "generation" | "compaction";
    attempt?: number;
    retryable: boolean;
    retry_delay_ms?: number;
    duration_ms: number;
  };

/** 日志记录实际执行，身份不随公开时间线的修订、停止或重置改变。 */
type AgentLogEvent =
  | ({
      event: "message";
      role: "user" | "assistant";
      stop_reason?: AgentStopReason;
      parts: AgentLogPart[];
      status: AgentLogStatus;
      duration_ms?: number; // SDK 请求耗时，包含首段等待。
      request?: AgentModelRequestInfo;
      diagnostics?: JsonValue;
    } & AgentLogTiming)
  | ({ event: "model_request"; status: "error" } & AgentModelRequestFailure)
  | {
      event: "tool_start";
      tool_call_id: string;
      tool_name: string;
      input: JsonValue;
      started_at: string;
    }
  | ({
      event: "tool_end";
      tool_call_id: string;
      tool_name: string;
      output: AgentToolLogOutput;
      status: AgentLogStatus;
      stop_reason?: AgentStopReason;
      duration_ms?: number; // SDK 工具任务从首次启动到结算的耗时，包含钩子、挂起、重跑与未执行失败。
    } & AgentLogTiming)
  | {
      event: "tool_diagnostic";
      task_id: number;
      tool_call_id: string;
      tool_name: string;
      ended_at: string;
    }
  | { event: "run_start"; mode: "prompt" | "queued" | "continue"; started_at: string }
  | ({
      event: "run_end";
      status: AgentLogStatus;
      stop_reason?: AgentStopReason;
      failure?: { operation: "compaction"; task_id: number };
    } & AgentLogTiming)
  | { event: "compaction_start"; reason: string; task_id: number; started_at: string }
  | ({
      event: "compaction_end";
      status: AgentLogStatus | "skipped";
      reason: string;
      task_id: number;
      stop_reason?: AgentStopReason;
    } & AgentLogTiming)
  | { event: "stop_requested"; stop_reason: AgentStopReason }
  | {
      event: "operation_end";
      operation: "input_prepare" | "compaction" | "cleanup" | "sdk";
      status: "error";
      ended_at: string;
    }
  | { event: "reset"; reason: string }
  | { event: "revise"; round_id: string; role: "user" }
  | { event: "revise"; round_id: string; role: "assistant"; text: string };

/** 可选的子代理日志上下文，标记每条并发事件所属子会话。 */
export type AgentLogScope = Readonly<{
  conversation_id: number;
  subagent_id?: string;
  persona?: AgentSubagentPersonaId;
}>;

export type AgentLogContent = AgentLogEvent & {
  kind: "agent";
  runtime_id: string;
  chat_id: string;
  round_id?: string;
  run_id?: string;
  subagent_id?: string;
  persona?: AgentSubagentPersonaId;
};

type AgentLogRun = { run_id: string; round_id: string; started_at: string };
type AgentLogMessage = { started_at: string; message: AssistantMessage; scope?: AgentLogScope };
type AgentToolLogDiagnostic = Pick<AgentLogEnd, "error" | "level" | "stop_reason"> & {
  toolCallId: string;
  toolName: string;
};

/** 每个 SDK runtime 持有执行归属和待写诊断，随会话刷新及关闭完成落盘。 */
export class AgentRuntimeLog {
  private readonly pending: LogAppendPayload[] = []; // 接收时冻结身份与诊断，提交回调之外统一落盘
  private readonly runtime_id = uuidv7(); // reset 后的迟到事件仍属于创建它的 runtime
  private run: AgentLogRun | null = null; // 仅活动尝试拥有 round/run 关联
  private readonly assistants = new Map<number, AgentLogMessage>(); // 按会话隔离并发流式消息，防止主/子代理串槽
  private readonly compaction_start_times = new Map<number, string>(); // 原生任务配对起止，手动压缩独立于 run
  private readonly tool_start_times = new Map<
    string,
    { started_at: string; scope?: AgentLogScope }
  >(); // 并行工具分别配对终帧
  private readonly tool_diagnostics = new Map<number, AgentToolLogDiagnostic>(); // SDK `taskId` 关联未入历史的宿主诊断，回执消费或收尾释放

  /** 共用应用日志写入口，记录器只拥有执行关联状态。 */
  public constructor(
    private readonly log_manager: Pick<LogWriter, "append">,
    private readonly chat_id: string,
  ) {}

  /** continue 保留轮次身份，每次真正执行分配新的 run，耗时不包含失败后的用户等待。 */
  public begin_run(round_id: string, mode: "prompt" | "queued" | "continue"): void {
    this.run = { run_id: uuidv7(), round_id, started_at: new Date().toISOString() };
    this.append({ event: "run_start", mode, started_at: this.run.started_at });
  }

  /** SDK Promise 结算后才记录真实结束，UI 提前停止不会改变此处的时钟。 */
  public finish_run(
    status: AgentLogStatus,
    details: Pick<AgentLogEnd, "stop_reason" | "error"> & {
      failure?: { operation: "compaction"; task_id: number };
    } = {},
  ): void {
    this.finish_tools();
    if (this.run === null) return;
    for (const conversation_id of this.assistants.keys()) {
      this.finish_assistant(conversation_id, status, details.stop_reason);
    }
    this.append(
      {
        event: "run_end",
        status,
        ...(details.stop_reason === undefined ? {} : { stop_reason: details.stop_reason }),
        ...(details.failure === undefined ? {} : { failure: details.failure }),
        started_at: this.run.started_at,
        ended_at: new Date().toISOString(),
      },
      details,
    );
    this.run = null;
  }

  /** 执行拥有者已经受理停止，手动压缩也记录请求。 */
  public request_stop(stop_reason: AgentStopReason): void {
    this.append({ event: "stop_requested", stop_reason });
  }

  /** 在 runtime 隔离前追加重置原因，保留旧执行的收尾归属。 */
  public reset(reason: string): void {
    this.append({ event: "reset", reason });
  }

  /** 只修订最新 `round`。用户新正文由实际发送记录，人工助手正文在此保存。 */
  public revise(round_id: string, role: "user" | "assistant", text: string): void {
    this.append(
      role === "user"
        ? { event: "revise", round_id, role }
        : { event: "revise", round_id, role, text },
    );
  }

  /** 用 SDK 已提交的起点配对结果，并在待写期间持有输入快照。 */
  public record_tool_start(
    call: Pick<ToolCall, "id" | "name" | "arguments">,
    startedAt: number,
    scope?: AgentLogScope,
  ): void {
    const started_at = new Date(startedAt).toISOString();
    const key = scope === undefined ? call.id : `${scope.conversation_id}:${call.id}`;
    this.tool_start_times.set(key, { started_at, ...(scope === undefined ? {} : { scope }) });
    this.append(
      {
        event: "tool_start",
        tool_call_id: call.id,
        tool_name: call.name,
        input: copyJson(call.arguments),
        started_at,
      },
      {},
      scope,
    );
  }

  /** 捕获时固定原始异常和停止来源，等待 SDK 提交回执关联。 */
  public record_tool_diagnostic(task_id: number, diagnostic: AgentToolLogDiagnostic): void {
    this.tool_diagnostics.set(task_id, {
      ...diagnostic,
      ...(diagnostic.error === undefined ? {} : { error: to_log_error(diagnostic.error) }),
    });
  }

  /** 已记录启动的工具用 SDK 结果结算，含执行前的校验失败。 */
  public record_tool_result(
    record: Pick<EntryRecord, "byTaskId" | "data">,
    message: ToolResultMessage,
    stop_reason?: AgentStopReason,
    scope?: AgentLogScope,
  ): void {
    const diagnostic =
      record.byTaskId === undefined ? undefined : this.tool_diagnostics.get(record.byTaskId);
    if (record.byTaskId !== undefined) this.tool_diagnostics.delete(record.byTaskId);
    const key =
      scope === undefined ? message.toolCallId : `${scope.conversation_id}:${message.toolCallId}`;
    const started = this.tool_start_times.get(key) ?? this.tool_start_times.get(message.toolCallId);
    if (started === undefined) return; // 未启动的调用和只回放结果的历史任务没有执行日志。
    this.tool_start_times.delete(key);
    this.tool_start_times.delete(message.toolCallId);
    const status = read_agent_tool_result_status(record, message);
    const stopped_by = diagnostic?.stop_reason ?? stop_reason;
    this.append(
      {
        event: "tool_end",
        tool_call_id: message.toolCallId,
        tool_name: message.toolName,
        started_at: started.started_at,
        ended_at: new Date(message.timestamp).toISOString(),
        output: normalize_agent_tool_log_output(message, status),
        status,
        ...(status !== "stopped" || stopped_by === undefined ? {} : { stop_reason: stopped_by }),
        ...(message.durationMs === undefined ? {} : { duration_ms: message.durationMs }),
      },
      { ...diagnostic, level: diagnostic?.level ?? "info" },
      scope ?? started.scope,
    );
  }

  /** 提交失败时仅保存未消费的原始诊断，不能把执行返回当成已完成回执。 */
  public finish_tools(): void {
    for (const [task_id, diagnostic] of this.tool_diagnostics) {
      if (diagnostic.error === undefined) continue;
      this.append(
        {
          event: "tool_diagnostic",
          task_id,
          tool_call_id: diagnostic.toolCallId,
          tool_name: diagnostic.toolName,
          ended_at: new Date().toISOString(),
        },
        diagnostic,
      );
    }
    this.tool_diagnostics.clear();
    // 缺少终帧的工具只保留 start 事实，不能制造输出或完成时间。
    this.tool_start_times.clear();
  }

  /** 订阅早于公开状态筛选，重置后的旧 SDK 终帧仍写入旧会话。 */
  public handle_event(event: AgentLogInput, scope?: AgentLogScope): void {
    const slot = scope?.conversation_id ?? 0;
    switch (event.type) {
      case "message_start":
        if (event.message.role === "user") {
          const time = new Date().toISOString();
          const content = event.message.content;
          const parts: AgentLogPart[] =
            typeof content === "string"
              ? [{ kind: "text", text: content }]
              : content.map((part): AgentLogPart => {
                  if (part.type === "text") return { kind: "text", text: part.text };
                  return { kind: "image", mime_type: part.mimeType };
                });
          this.append(
            {
              event: "message",
              role: "user",
              parts,
              status: "success",
              started_at: time,
              ended_at: time,
            },
            {},
            scope,
          );
        } else if (event.message.role === "assistant") {
          this.assistants.set(slot, {
            started_at: new Date().toISOString(),
            message: event.message,
            ...(scope === undefined ? {} : { scope }),
          });
        }
        break;
      case "message_update": {
        // 流式期间仅保存最新消息引用，避免每个分片重复投影整段正文。
        const current = this.assistants.get(slot);
        if (event.message.role === "assistant" && current !== undefined)
          current.message = event.message;
        break;
      }
      case "message_end":
        // SDK 对早期失败也先补发 start，只封口已观察到的消息。
        if (event.message.role === "assistant" && this.assistants.has(slot)) {
          this.finish_assistant(
            slot,
            event.message.stopReason === "aborted"
              ? "stopped"
              : event.message.stopReason === "error"
                ? "error"
                : "success",
            event.stop_reason,
            event.message,
            event.request,
          );
        }
        break;
      case "compaction_start": {
        const started_at = new Date().toISOString();
        this.compaction_start_times.set(event.task_id, started_at);
        this.append(
          {
            event: "compaction_start",
            reason: event.reason,
            task_id: event.task_id,
            started_at,
          },
          {},
          scope,
        );
        break;
      }
      case "compaction_end": {
        const started_at = this.compaction_start_times.get(event.task_id);
        if (started_at === undefined) break;
        this.compaction_start_times.delete(event.task_id);
        this.append(
          {
            event: "compaction_end",
            reason: event.reason,
            task_id: event.task_id,
            started_at,
            ended_at: new Date().toISOString(),
            status: event.status,
            ...(event.stop_reason === undefined ? {} : { stop_reason: event.stop_reason }),
          },
          event,
          scope,
        );
        break;
      }
    }
  }

  /** 只有安排了退避的失败才降为警告，重试耗尽仍按错误记录。 */
  public record_model_request_failure(
    details: AgentModelRequestFailure,
    error: Error,
    scope?: AgentLogScope,
  ): void {
    this.append(
      { event: "model_request", status: "error", ...details },
      { error, level: details.retry_delay_ms === undefined ? "error" : "warning" },
      scope,
    );
  }

  /** 终帧与中断收尾共用出口，仅在有正文或诊断时写入消息记录。 */
  private finish_assistant(
    slot: number,
    status: AgentLogStatus,
    stop_reason?: AgentStopReason,
    final_message?: AssistantMessage,
    request?: AgentModelRequestInfo,
  ): void {
    const assistant = this.assistants.get(slot);
    if (assistant === undefined) return;
    this.assistants.delete(slot);
    const { durationMs: duration_ms, diagnostics } = final_message ?? {};
    const final_parts =
      final_message === undefined ? null : project_assistant_message_parts(final_message);
    // 终帧缺少可见正文时回退投影最后观察到的流式消息，同引用时不重复投影。
    const fallback_parts =
      final_parts !== null || final_message === assistant.message
        ? null
        : project_assistant_message_parts(assistant.message);
    const parts = final_parts ?? fallback_parts ?? [];
    if (parts.length === 0 && !diagnostics?.length) return;
    this.append(
      {
        event: "message",
        role: "assistant",
        started_at: assistant.started_at,
        parts,
        status,
        ...(status === "stopped" && stop_reason !== undefined ? { stop_reason } : {}),
        ended_at: new Date().toISOString(),
        ...(duration_ms === undefined ? {} : { duration_ms }),
        ...(request === undefined ? {} : { request }),
        ...(diagnostics?.length
          ? {
              // 供应商错误与自由格式详情可能回显请求，只展开已知的输入转换元数据。
              diagnostics: copyJson(
                diagnostics.map(({ type, timestamp, details }) =>
                  type === "openai_input_transformations"
                    ? { type, timestamp, details }
                    : { type, timestamp },
                ),
                { omitUndefinedProperties: true },
              ),
            }
          : {}),
      },
      {},
      assistant.scope,
    );
  }

  /** 没有原生任务终帧的准备与清理失败仍携带所属会话和执行身份。 */
  public report_failure(
    operation: "input_prepare" | "compaction" | "cleanup" | "sdk",
    error: unknown,
    context?: LogErrorContextInput,
  ): void {
    this.append(
      { event: "operation_end", operation, status: "error", ended_at: new Date().toISOString() },
      {
        error,
        context,
        level: operation === "cleanup" ? "warning" : "error",
      },
    );
  }

  /** 会话在提交回调之外刷新或关闭时，按接收顺序写出日志。 */
  public flush(): void {
    for (const payload of this.pending.splice(0)) this.log_manager.append(payload);
  }

  /** 接收时固定会话身份与载荷，`flush()` 时统一写出。 */
  private append(
    event: AgentLogEvent,
    diagnostic: {
      error?: unknown;
      level?: LogLevel;
      context?: LogErrorContextInput | undefined;
    } = {},
    scope?: AgentLogScope,
  ): void {
    const content: AgentLogContent = {
      kind: "agent",
      ...event,
      runtime_id: this.runtime_id,
      chat_id: this.chat_id,
      ...(this.run === null ? {} : { round_id: this.run.round_id, run_id: this.run.run_id }),
      ...(scope?.subagent_id === undefined ? {} : { subagent_id: scope.subagent_id }),
      ...(scope?.persona === undefined ? {} : { persona: scope.persona }),
    };
    // 预期工具失败可归为 `info`，控制台输出以最终等级为准。
    const level =
      diagnostic.level ?? ("status" in event && event.status === "error" ? "error" : "info");
    this.pending.push({
      level,
      ...(diagnostic.error === undefined
        ? {}
        : { error: to_log_error(diagnostic.error, diagnostic.context) }),
      source: "agent",
      content,
      targets: {
        console: level === "warning" || level === "error" || level === "fatal",
        window: true,
      },
    });
  }
}

/** 可逐字重建的工具正文只存一份，独有 details 和文本原样保留，图片只存媒体类型。 */
export function normalize_agent_tool_log_output(
  result: Pick<ToolResultMessage, "content" | "details" | "toolName">,
  status: AgentLogStatus,
): AgentToolLogOutput {
  const details = result.details === undefined ? undefined : copyJson(result.details);
  const first = result.content[0];
  if (
    result.content.length === 1 &&
    first?.type === "text" &&
    Object.keys(first).length === 2 &&
    details !== undefined &&
    first.text === JsonTool.stringifyStrict(details)
  ) {
    // 只裁剪成功读取的技能正文，错误和无法从 details 还原的内容仍要保留。
    if (
      result.toolName === "read_skill" &&
      status === "success" &&
      is_json_record(details) &&
      typeof details["content"] === "string"
    ) {
      const { content, ...metadata } = details;
      return { kind: "json", value: { ...metadata, bytes: Buffer.byteLength(content) } };
    }
    return { kind: "json", value: details };
  }
  const content = result.content.map<JsonValue>((part) =>
    part.type === "image" ? { type: "image", mimeType: part.mimeType } : { ...part },
  );
  return { kind: "content", content, ...(details === undefined ? {} : { details }) };
}
