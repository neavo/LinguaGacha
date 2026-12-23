import path from "node:path";
import { scheduler } from "node:timers/promises";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  is_json_record,
  read_json_record,
  read_json_string,
  type JsonRecord,
} from "../../domain/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  configure as configure_agent,
  createRegistry,
  defineExtension,
  GenerationTask,
  CompactionTask,
  Harness,
  ProviderDoc,
  type ProviderState,
  type Extension,
  type Storage,
  type Cursor,
  type Page,
  type ReportInfo,
  hook,
  section,
  AssistantEntry,
  LiveDoc,
  UsageDoc,
  type CommitPublication,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type EntryId,
  type EntryRecord,
  type Submission,
  type Tx,
  type SubmissionId,
  type TaskId,
  type TaskRecord,
  type ToolExecutionApi,
  type ToolRegistration,
  type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { isContextOverflow, isRecoverableLength } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai/utils/retry";
import {
  uuidv7,
  type MutableModels,
  type Model,
  type Api,
  type ModelThinkingLevel,
  type AssistantMessageEvent,
  type AssistantMessage,
  type ImageContent,
} from "@earendil-works/pi-ai";
import { default_native_fs } from "../../native/native-fs";
import type {
  AgentChatModelBinding,
  AgentContextSnapshot,
  AgentEntry,
  AgentInputCommandKind,
  AgentMessageInput,
  AgentTokenSpeedSnapshot,
  AgentUsageSnapshot,
  AgentEntryStatus,
} from "../../shared/agent";
import type {
  AgentSubagentPersonaId,
  AgentSubagentSnapshot,
  AgentSubagentSummary,
} from "../../shared/agent-subagent";
import type { RuntimeLease } from "../runtime-operation-gate";
import { NO_MODEL_REQUIRED } from "../../domain/model";
import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import { AppError } from "../../shared/error";
import type { PreparedAgentMessage } from "./agent-message-input";
import { AgentInputQueue } from "./agent-input-queue";
import {
  AgentChatDoc,
  AGENT_INPUT_ENTRY_KIND,
  type AgentChatData,
  type AgentInputRecord,
} from "./agent-chat-data";
import { read_agent_compaction_result, type AgentCompactionResult } from "./agent-compaction";
import { AgentChatView, assistant_entry_id } from "./agent-chat-view";
import { AGENT_KEEP_RECENT_TOKENS, read_agent_chat_context } from "./agent-chat-context";
import type { AgentImageService } from "./agent-image-service";
import { requires_jpeg_request_images } from "../llm/llm-request";
import {
  narrow_request_image_limit,
  prepare_request_images,
  resolve_request_image_limit,
  type AgentRequestImageLimit,
} from "./agent-request-image-budget";
import {
  AgentRuntimeLog,
  type AgentLogScope,
  type AgentModelRequestInfo,
  type AgentStopReason,
} from "./agent-runtime-log";
import { read_agent_tool_calls } from "./agent-message";
import {
  AGENT_SUBAGENT_END_ENTRY_KIND,
  AGENT_SUBAGENT_MAX_TURNS,
  AGENT_SUBAGENT_RESULT_MAX_BYTES,
  AGENT_SUBAGENT_START_ENTRY_KIND,
  AgentSubagentView,
  read_agent_subagent_end,
  read_agent_subagent_start,
  truncate_utf8_text,
  type AgentSubagentEndData,
  type AgentSubagentStartData,
  type AgentSubagentToolResult,
} from "./agent-subagent";
import {
  agent_tool_result,
  normalize_agent_tool_error,
  is_agent_cancellation,
} from "./tool-definition";

// 瞬时故障最多退避一分钟，重试由 `Harness` 统一调度。
const RETRY_SETTINGS = {
  enabled: true,
  maxRetries: 5,
  baseDelayMs: 2_000,
  maxAgentDelayMs: 30_000,
};
const RESTORE_SCAN_PAGE_SIZE = 500; // 恢复历史时每页扫描的 SDK 记录数

/** 每次调用只保留最后一次 `fetch` 的诊断，避免鉴权刷新后沿用前一次失败。 */
function observe_agent_fetch(model: Model<Api>, send: typeof fetch) {
  const identity = { provider: model.provider, protocol: model.api, model_id: model.id };
  let info: AgentModelRequestInfo = identity;
  let cause: unknown;
  const fetch_request: typeof fetch = async (input, init) => {
    const sample: AgentModelRequestInfo = { ...identity };
    info = sample;
    cause = undefined;
    // 只测量内存中的请求体，读取流会影响供应商实际发送的内容。
    const body = init?.body;
    if (typeof body === "string") sample.request_bytes = Buffer.byteLength(body);
    else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
      sample.request_bytes = body.byteLength;
    const started = performance.now();
    try {
      const response = await send(input, init);
      sample.http_status = response.status;
      return response;
    } catch (error) {
      cause = error; // SDK 终帧只保留错误文本。
      throw error;
    } finally {
      sample.ttfb_ms = Math.round(performance.now() - started);
    }
  };
  return { fetch: fetch_request, info: () => info, cause: () => cause };
}

/** SDK 可能在失败前先发 `start`。暂存它直到收到首个内容事件，避免重试重复发布消息。 */
async function* stream_with_image_retry(
  stream: AsyncIterable<AssistantMessageEvent>,
  retry: (error: AssistantMessage) => AsyncIterable<AssistantMessageEvent> | null,
): AsyncIterable<AssistantMessageEvent> {
  attempts: while (true) {
    let start: AssistantMessageEvent | undefined;
    let published = false;
    for await (const event of stream) {
      if (event.type === "start") {
        start = event;
        continue;
      }
      if (!published && event.type === "error" && event.reason === "error") {
        const next = retry(event.error);
        if (next) {
          stream = next;
          continue attempts;
        }
      }
      if (start) {
        yield start;
        start = undefined;
      }
      published = true;
      yield event;
    }
    return;
  }
}

/** 合并 SDK 任务取消与产品执行停止信号，保证点击停止瞬间即可中止鉴权与网络请求。 */
function combine_abort_signal(
  request: AbortSignal | undefined,
  execution: AbortSignal | undefined,
): AbortSignal | undefined {
  if (request === undefined) return execution;
  if (execution === undefined || request === execution) return request;
  return AbortSignal.any([request, execution]);
}

/** 跨事务原子落盘的产品输入命令身份，供重连查询与幂等去重。 */
export type AgentInputCommandSpec = Readonly<{
  id: string;
  kind: AgentInputCommandKind;
  request: JsonRecord;
}>;

/** 需要写入 SDK `AgentDoc` 的模型与思考等级快照。 */
export type AgentModelSelection = Readonly<{
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
}>;

export type AgentSubmitOptions = {
  queuedId?: string | null | undefined;
  conversation?: Conversation | undefined;
  agent?: AgentModelSelection | undefined; // 需要同事务写入 SDK 的模型配置，缺省表示沿用分支当前配置
  change?: ((state: AgentChatData) => void) | undefined;
};

/** 轮次分叉与用户修订共用事务内更新，避免旧意图进入新分支。 */
function switch_branch(state: AgentChatData, conversationId: ConversationId): void {
  state.activeConversationId = conversationId;
  state.queue = { items: [], paused: false };
  state.doing = null;
}

/** 在受理事务内原子记录已确认的产品命令，供重连查询与幂等去重。 */
function record_accepted_command(state: AgentChatData, command: AgentInputCommandSpec): void {
  state.commands[command.id] = {
    kind: command.kind,
    request: command.request,
    status: "accepted",
  };
}

/** 工具开始帧先发布，再执行副作用。SDK 停靠结果直接沿原契约返回。 */
function wrap_agent_tool(chat: AgentChat, tool: ToolRegistration): ToolRegistration {
  return {
    ...tool,
    execute: async (params, api, context) => {
      const execution = chat.execution;
      try {
        await chat.flush();
        await scheduler.yield();
        return await tool.execute(params, api, context);
      } catch (error) {
        if (is_agent_cancellation(error, context.abortSignal)) {
          chat.log.record_tool_diagnostic(api.taskId, {
            toolCallId: api.callId,
            toolName: tool.name,
            ...(execution?.stop_reason == null ? {} : { stop_reason: execution.stop_reason }),
          });
          throw error;
        }
        const failure = normalize_agent_tool_error(error);
        const expected = failure.severity === "expected";
        chat.log.record_tool_diagnostic(api.taskId, {
          toolCallId: api.callId,
          toolName: tool.name,
          ...(expected ? {} : { error }),
          level: expected ? "info" : failure.severity === "warning" ? "warning" : "error",
        });
        return { ...agent_tool_result(failure.details), isError: true };
      }
    },
  };
}

/** 一个轮次的取消与恢复共用执行身份，连续轮次借用同一个运行租约。 */
export type AgentExecution = {
  readonly controller: AbortController;
  readonly lease: RuntimeLease;
  stop_reason: AgentStopReason | null; // 执行拥有者在取消前固定来源，迟到收尾沿用该执行
  command?: AgentInputCommandSpec; // 只关联本次产品命令的首次 SDK 输入，后续自动轮次独立
  roundId: string | null;
  phase: "preparing" | "running" | "compacting" | "settling";
  acceptance: Promise<unknown> | null;
  cancellation?: Promise<void>; // 重复停止与生命周期关闭等待同一次 SDK 取消
  recoveryUsed: boolean;
  recoveryTask: TaskId | null;
  batchStopped: boolean; // 用户停止任一批量工具后，本轮拒绝从两个入口再次启动。
  filesExported: boolean; // 本轮至少一次 `generateFiles()` 已成功生成暂存成果。
};

/** 无人值守只替代普通对话中的确认，保留流程要求的工具调用。 */
export const UNATTENDED_PROMPT = [
  "# 无人值守翻译",
  "",
  "- 按指令要求完成所有任务目标，无需向用户提问或确认并等待回复",
  "- 将核对过的成果写入 `getOutputPaths()` 返回的对应目录，不要以工作区路径交付",
].join("\n");

type ChatOptions = {
  documentKey: string;
  storage: Storage;
  isNew?: boolean; // 刚初始化的空会话跳过遗留任务扫描与历史恢复，减少无意义开关库
  readBatch?: <T>(callback: () => Promise<T>) => Promise<T>;
  cwd: string;
  models: MutableModels;
  commonTools?: ToolRegistration[]; // 主会话与子代理共用的基础工具（如 `read_skill`）
  tools: ToolRegistration[]; // 主会话专属工具集合
  subagentTools?: ToolRegistration[]; // 子代理受限工具集合（如受限 `workspace_run`）
  systemPrompt: () => string;
  subagentPrompt?: () => string; // 子代理精简系统指令（缺省为空串，仅单测可省略）
  unattended?: boolean;
  workspacePrompt: string;
  searchPrompt: () => string; // 动态搜索能力段，返回空串时省略
  skillsPrompt: () => string;
  continueText: () => string;
  log: AgentRuntimeLog;
  images: Pick<AgentImageService, "prepare_jpeg">;
  onChange: () => void;
  onModelEvent: (event: AssistantMessageEvent, subagentId: string | null) => void;
  onCloseProviderSession?: (sessionId: string) => Promise<void>;
  onClosing?: (chat: AgentChat) => void;
};

/** 单条会话路由在内存中的已省略水位状态；路由上限跨会话共享以复用网关实测收紧结果。 */
type AgentRequestImagePrefixState = Readonly<{
  omitted: number; // 当前会话与前缀边界下已确认发送的单调省略下界
  boundary: symbol; // 记录该水位归属的前缀边界，压缩或编辑后自动重置水位
}>;

/** 产品会话直接使用 durable 公共接口，拥有输入、历史、恢复、压缩与子代理提交边界。 */
export class AgentChat {
  public readonly models: MutableModels;
  public model: Model<Api> | null = null; // 打开历史不解析模型，请求前由 `configure` 采用当前配置
  public readonly log: AgentRuntimeLog;
  public execution: AgentExecution | null = null;
  public readonly view = new AgentChatView();
  /** 按需取得公开历史，日常增量由投影直接发布。 */
  public get entries(): AgentEntry[] {
    return this.view.entries;
  }
  /** 供主会话快照读取当前分支的角色摘要。 */
  public get subagents(): AgentSubagentSummary[] {
    return this.view.subagents;
  }
  public context: AgentContextSnapshot = { tokens: null, compactable: false };
  /** 读取全部分支与子会话累计消耗，修订历史仍保留已发生用量。 */
  public get usage(): AgentUsageSnapshot {
    return this.view.usage;
  }
  public state: Readonly<AgentChatData> = AgentChatDoc.definition.initial(null); // 只读提交快照，写入由 `Harness` 事务生成
  private readonly taskExecutions = new Map<TaskId, AgentExecution>(); // 仅跟踪主会话在途任务，Hook 沿用创建任务时的执行身份
  private readonly pendingCompactionLogs = new Map<number, string>(); // 开始时固定原因，摘要写入后结算日志
  private readonly routeImageLimits = new Map<string, AgentRequestImageLimit>(); // 路由级收紧上限，跨主/子会话复用
  private readonly requestImagePrefixes = new Map<string, AgentRequestImagePrefixState>(); // 按 `(conversationId, route)` 隔离已省略水位
  private readonly sessionConversations = new Map<string, ConversationId>(); // `ProviderDoc.sessionId` 到会话身份的实时映射
  private readonly historyBoundaries = new Map<ConversationId, symbol>(); // 每个会话独立的前缀边界，子会话压缩不击穿主控缓存
  private readonly subagentLiveObservations = new Map<ConversationId, () => void>(); // 仅运行中的子代理持有 `LiveDoc` 订阅
  private commonExtension!: Extension;
  private subagentExtension!: Extension;
  private harness!: Harness;
  private conversation!: Conversation; // 已受理的活动分支
  private configured_agent: {
    conversationId: ConversationId;
    provider: string;
    modelId: string;
    thinkingLevel: ModelThinkingLevel;
  } | null = null; // 当前分支已提交到 SDK `AgentDoc` 的模型配置，用于跳过重复写库
  private compactionReason: "manual" | "length" = "manual"; // 产品主动压缩补充触发原因，SDK 自动压缩沿用原原因
  public readonly read_history_boundary = (sessionId?: string): symbol =>
    this.get_history_boundary(this.resolve_conversation_id(sessionId));
  private contextDirty = true; // 历史条目或活动分支变化后重新计算上下文用量
  private refreshWork: Promise<void> | null = null; // 合并提交后的刷新，命令回执等待同一次处理
  private refreshFailure: unknown; // 投影失败时命令不能用旧修订号确认成功
  private dirty = false; // 提交后仍有投影工作，与内存上下文重算独立
  private closed = false; // 实例关闭后拒绝继续调度投影或发布流式事件
  public sealed = false; // SDK 开始关闭即封闭受理，终止回执到达后才确认故障原因
  public failure: unknown; // 宿主或投影触发的首次不可恢复故障
  private failedRound: string | null = null; // 封闭瞬间正在运行的轮次身份，用于标记故障终态
  private failedAt = 0; // 封闭时间戳，供故障轮次记录结束时间
  private closing: Promise<void> | null = null; // 关闭只执行一次，所有调用者等待同一收尾
  private unsubscribe = () => {}; // 释放提交观察订阅的句柄
  private liveObservation?: { id: ConversationId; detach(): void }; // 分支切换时解除旧订阅

  /** 仅保存依赖引用，受控模型代理在 `open` 装配 `Harness` 时创建。 */
  private constructor(private readonly options: ChatOptions) {
    this.models = options.models;
    this.log = options.log;
  }

  /** 按 `ProviderDoc.sessionId` 还原所属会话身份，缺省或尚未登记时回落主分支。 */
  private resolve_conversation_id(sessionId?: string): ConversationId {
    if (sessionId !== undefined) {
      const mapped = this.sessionConversations.get(sessionId);
      if (mapped !== undefined) return mapped;
    }
    return this.conversation.id;
  }

  /** 读取并惰性初始化指定会话的前缀边界符号。 */
  private get_history_boundary(conversationId: ConversationId): symbol {
    let boundary = this.historyBoundaries.get(conversationId);
    if (boundary === undefined) {
      boundary = Symbol();
      this.historyBoundaries.set(conversationId, boundary);
    }
    return boundary;
  }

  /** 为日志附带会话与子代理上下文，便于排查并发子代理问题。 */
  private log_scope(conversationId: ConversationId): AgentLogScope {
    const start = this.view.subagentStarts.get(conversationId);
    if (start === undefined) return { conversation_id: conversationId };
    return {
      conversation_id: conversationId,
      subagent_id: String(conversationId),
      persona: start.persona,
    };
  }

  /** 仅在 `Harness` 的代理上观测请求，保留原模型实例供供应商注册。 */
  private create_harness_models(): MutableModels {
    const stream = this.models.streamSimple.bind(this.models);
    // 正文和摘要共用请求出口，按 sessionId 隔离主/子代理日志、测速与图片预算水位。
    const open_stream = (
      operation: "generation" | "compaction",
      model: Model<Api>,
      context: Parameters<typeof stream>[1],
      request?: Parameters<typeof stream>[2],
    ) => {
      const execution = this.execution;
      const signal = combine_abort_signal(request?.signal, execution?.controller.signal);
      let trace: ReturnType<typeof observe_agent_fetch>;
      let started: number | undefined;
      const conversation_id = this.resolve_conversation_id(request?.sessionId);
      const is_main = conversation_id === this.conversation.id;
      const scope = this.log_scope(conversation_id);
      // 每次发送重新计时并隔离诊断，避免重试在发起 HTTP 前失败时沿用旧状态。
      const send = (payload: typeof context) => {
        trace = observe_agent_fetch(model, request?.fetch ?? globalThis.fetch);
        started = performance.now();
        return stream(model, payload, {
          ...request,
          ...(signal === undefined ? {} : { signal }),
          fetch: trace.fetch,
        });
      };
      const record_failure = (message: AssistantMessage, in_place_retry = false) => {
        if (started === undefined || signal?.aborted) return;
        const live = is_main ? this.view.live : this.view.liveSubagents.get(conversation_id)?.live;
        // 后台压缩已关闭，当前会话只有一个阻塞摘要。
        const attempt =
          operation === "generation" ? live?.generation?.attempt : live?.compactions?.[0]?.attempt;
        // 正文溢出走压缩恢复，摘要只按供应商错误分类；原地撤图重试属于可恢复重试但无退避延迟。
        const retryable =
          in_place_retry ||
          (isRetryableAssistantError(message) &&
            (operation === "compaction" || !isContextOverflow(message)));
        const retry =
          !in_place_retry &&
          retryable &&
          RETRY_SETTINGS.enabled &&
          attempt !== undefined &&
          attempt <= RETRY_SETTINGS.maxRetries;
        this.log.record_model_request_failure(
          {
            ...trace.info(),
            operation,
            ...(attempt === undefined ? {} : { attempt }),
            retryable,
            ...(retry ? { retry_delay_ms: retryDelayMs(RETRY_SETTINGS, attempt) } : {}),
            duration_ms: message.durationMs ?? Math.round(performance.now() - started),
            started_at: new Date(performance.timeOrigin + started).toISOString(),
            ended_at: new Date().toISOString(),
          },
          new Error(message.errorMessage ?? "Model request failed", {
            cause: trace.cause(),
          }),
          scope,
        );
      };
      let commit_image_state: (() => void) | undefined; // 仅在服务端成功接纳请求后固化本轮已省略下界
      return lazyStream(
        model,
        async () => {
          await this.wait_for_acceptance(execution);
          if (operation === "compaction" || model.api === "antigravity-acp") return send(context);
          // 相同模型通过不同网关发送时，上限与已省略水位各自独立；水位按会话独立隔离。
          const route = `${model.provider}\0${model.baseUrl}\0${model.id}`;
          const prefix_key = `${conversation_id}\0${route}`;
          const boundary = this.get_history_boundary(conversation_id);
          const previous_prefix = this.requestImagePrefixes.get(prefix_key);
          const same_prefix =
            previous_prefix !== undefined && previous_prefix.boundary === boundary;
          let limit = resolve_request_image_limit(model, this.routeImageLimits.get(route));
          const floor = same_prefix ? previous_prefix.omitted : 0; // 分叉或前缀改写后重置水位，保留路由上限
          const project = await prepare_request_images(context, {
            floor,
            ...(requires_jpeg_request_images(model)
              ? {
                  jpeg: {
                    limit,
                    convert: async (image) =>
                      (await this.options.images.prepare_jpeg(image, signal)).data,
                  },
                }
              : {}),
          });
          if (!project) return send(context);
          let projection = project(limit);
          const save_image_state = (omitted: number) => {
            this.routeImageLimits.set(route, limit);
            this.requestImagePrefixes.set(prefix_key, { omitted, boundary });
          };
          commit_image_state = () => save_image_state(projection.omitted);
          return stream_with_image_retry(send(projection.context), (error) => {
            if (signal?.aborted) return null;
            const next = narrow_request_image_limit(
              limit,
              projection,
              model.api,
              trace.info(),
              error.errorMessage,
            );
            if (!next) return null;
            const reduced = project(next);
            // 只有确实少发图片才消化本次失败，重试次数受原图数限制。
            if (reduced.sent_images >= projection.sent_images) return null;
            record_failure(error, true);
            limit = next;
            projection = reduced;
            save_image_state(floor); // 收紧后的路由上限立即保留，已省略下界等成功回包后再推进
            return send(reduced.context);
          });
        },
        {
          onEvent: (event) => {
            if (operation === "compaction") return;
            if (event.type === "start")
              this.log.handle_event({ type: "message_start", message: event.partial }, scope);
            else if (event.type === "done" || event.type === "error")
              this.log.handle_event(
                {
                  type: "message_end",
                  message: event.type === "done" ? event.message : event.error,
                  ...(event.type === "done" ? { request: trace.info() } : {}),
                  ...(execution?.stop_reason == null ? {} : { stop_reason: execution.stop_reason }),
                },
                scope,
              );
            else this.log.handle_event({ type: "message_update", message: event.partial }, scope);
            // 按会话身份隔离主控与子代理流式测速，防止并发子代理输出污染主对话均速。
            if (execution === this.execution && !execution?.controller.signal.aborted)
              this.options.onModelEvent(event, is_main ? null : String(conversation_id));
          },
          // 响应头前断连可能没有正文，按请求结果独立记录每次失败。
          onResult: (message) => {
            if (message?.stopReason === "error") record_failure(message);
            else if (message !== undefined && message.stopReason !== "aborted")
              commit_image_state?.();
          },
        },
        signal,
      );
    };
    return Object.assign(Object.create(this.models) as MutableModels, {
      completeSimple: (...args: Parameters<typeof stream>) =>
        open_stream("compaction", ...args).result(),
      streamSimple: (...args: Parameters<typeof stream>) => open_stream("generation", ...args),
    });
  }

  /** 模型请求等待候选分支受理，并沿用发起时的执行身份。 */
  private async wait_for_acceptance(execution: AgentExecution | null): Promise<void> {
    await execution?.acceptance;
    execution?.controller.signal.throwIfAborted();
  }

  /** 装配 `Harness`、分层 Extension 与提交订阅，遗留任务收尾后才交付会话。 */
  public static async open(options: ChatOptions): Promise<AgentChat> {
    const chat = new AgentChat(options);
    const registry = createRegistry();
    // 主会话与子代理共用底座放在各自前缀扩展之后，保持主控系统提示段落顺序与缓存前缀不变。
    const mainExtension = defineExtension({
      name: "linguagacha.main",
      tools: options.tools.map((tool) => wrap_agent_tool(chat, tool)),
      sections: [
        section("preamble", () => options.systemPrompt(), { tag: false }),
        section("execution_mode", () => (options.unattended ? UNATTENDED_PROMPT : undefined), {
          tag: false,
        }),
      ],
      hooks: [
        hook(GenerationTask, {
          onYield: (message, api) => {
            if (api.conversationId !== chat.conversation.id) return undefined;
            chat.register_recovery(chat.taskExecutions.get(api.taskId), message, api.taskId);
            return undefined;
          },
          afterResponse: async (message, api) => {
            if (api.conversationId !== chat.conversation.id) return;
            if (
              message.stopReason !== "length" &&
              message.stopReason !== "error" &&
              message.stopReason !== "aborted"
            )
              chat.reset_recovery(chat.taskExecutions.get(api.taskId));
          },
        }),
        hook(CompactionTask, {
          beforeCompact: async (compaction, api, context) => {
            if (api.conversationId !== chat.conversation.id) return;
            const execution = chat.taskExecutions.get(api.taskId);
            // `beforeCompact` 已确认摘要范围，此时持久化公开起点，恢复后沿用同一时间。
            await chat.harness.commit(async (tx) => {
              const state = await tx.doc(AgentChatDoc, options.documentKey, null);
              state.compactionStartedAt[api.taskId] ??= Date.now();
            }, context);
            if (compaction.reason === "overflow") chat.consume_recovery(execution, "overflow");
          },
        }),
      ],
    });
    const subagentExtension = defineExtension({
      name: "linguagacha.subagent",
      tools: (options.subagentTools ?? []).map((tool) => wrap_agent_tool(chat, tool)),
      sections: [
        section("preamble", () => options.subagentPrompt?.() || undefined, { tag: false }),
      ],
    });
    const commonExtension = defineExtension({
      name: "linguagacha.common",
      tools: (options.commonTools ?? []).map((tool) => wrap_agent_tool(chat, tool)),
      sections: [
        // 仅向非 ACP 且非默认占位的模型声明真实型号，避免部分推理模型跳过思考且不打断 ACP 暖会话复用。
        section("model", ({ agent: { model } }) =>
          model &&
          model.provider !== "antigravity-acp" &&
          model.modelId !== "" &&
          model.modelId !== NO_MODEL_REQUIRED
            ? `You are powered by the model ${model.modelId}`
            : undefined,
        ),
        section("cwd", () => options.cwd),
        section("workspace_contract", () => options.workspacePrompt, { tag: false }),
        section("web_search", () => options.searchPrompt() || undefined, { tag: false }),
        section("available_skills", () => options.skillsPrompt() || undefined, { tag: false }),
      ],
    });
    chat.commonExtension = commonExtension;
    chat.subagentExtension = subagentExtension;
    registry.install(mainExtension);
    registry.install(subagentExtension);
    registry.install(commonExtension);
    chat.harness = await Harness.open(
      options.storage,
      {
        models: chat.create_harness_models(),
        registry,
        settings: () => ({
          // 未显式声明扩展的会话（含全部历史工程主会话）默认装配主控扩展，无需数据迁移。
          extensions: [mainExtension, commonExtension],
          stream: { cacheRetention: "short" },
          compaction: {
            enabled: true,
            reserveTokens: AGENT_COMPACTION_RESERVE_TOKENS,
            backgroundTokens: 0,
            keepRecentTokens: AGENT_KEEP_RECENT_TOKENS,
          },
          // 重开会话一律放弃未完成流式输出，进度文档仅在阶段边界与关闭时合并落盘，避免流式期间高频开关 .lg。
          progress: { persistWithinMs: Number.POSITIVE_INFINITY },
          retry: RETRY_SETTINGS,
        }),
        identity: { attribution: null }, // 请求沿用宿主身份。
        onReport: ({ error, ...report }) =>
          chat.report_failure("sdk", new Error(report.kind, { cause: error }), report),
      },
      BACKGROUND_CONTEXT,
    );
    chat.harness.subscribeClose(() => chat.seal());
    void chat.harness.closed.then((end) => {
      if (end.kind === "failed") chat.failure ??= end.error;
      if (chat.failure !== undefined) chat.view.fail_round(chat.failedRound, chat.failedAt);
      options.onChange();
    });
    try {
      let readBatch: ChatOptions["readBatch"]; // 只有无遗留工作的会话可独占连接恢复。
      if (!options.isNew) {
        // 启动与检查会等待 SDK 后台恢复，不能持有工程连接进入这两步。
        const inspection = await chat.harness.inspect(BACKGROUND_CONTEXT);
        if (inspection.tasks.length === 0 && inspection.submissions.length === 0)
          readBatch = options.readBatch;
        for (const submission of inspection.submissions)
          if (submission.status === "queued")
            await chat.harness.abortSubmission(submission.id, BACKGROUND_CONTEXT);
        for (const task of inspection.tasks)
          await chat.harness.abortTask(task.record.id, BACKGROUND_CONTEXT);
        if (inspection.tasks.length > 0) {
          chat.harness.resume();
          await Promise.all(
            inspection.tasks.map(({ record }) =>
              chat.harness.waitForTask(record.id, BACKGROUND_CONTEXT),
            ),
          );
        }
      }
      const commitObservation = chat.harness.observeCommits({
        advance: (publication) => chat.observe_commit(publication),
        end: (end) => {
          if (end.kind === "listener_error") chat.fail_projection(end.error);
        },
      });
      chat.unsubscribe = () => commitObservation.detach();
      // 取消遗留任务后仍可能有后台提交，此时各次读取独立排队，避免与 SDK 互相等待。
      const restore = () => chat.restore_records();
      const restored = options.isNew
        ? undefined
        : await (readBatch ? readBatch(restore) : restore());
      if (restored !== undefined) {
        chat.conversation = restored;
      } else {
        let initialized = false;
        chat.conversation = await chat.harness.root(BACKGROUND_CONTEXT, {
          init: async (tx, id) => {
            initialized = true;
            const state = await tx.doc(AgentChatDoc, options.documentKey, null);
            state.activeConversationId = id;
            await tx.appendEntry(id, { kind: "linguagacha.start" });
          },
        });
        // `Harness.root` 在根会话已存在时跳过 `init`；此时缺少产品文档说明存储结构不一致。
        if (!initialized) throw new AppError("file.invalid_structure");
        const provider = await chat.harness.snapshot(
          ProviderDoc,
          chat.conversation.id,
          BACKGROUND_CONTEXT,
        );
        if (provider !== undefined)
          chat.sessionConversations.set(provider.sessionId, chat.conversation.id);
      }
      await chat.recover();
    } catch (error) {
      chat.closed = true;
      chat.unsubscribe();
      try {
        await chat.harness.close(BACKGROUND_CONTEXT);
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Agent open and cleanup failed", {
          cause: error,
        });
      } finally {
        chat.log.flush();
      }
      throw error;
    }
    return chat;
  }

  /** 服务取得租约后交付执行身份，恢复状态只由当前会话初始化和修改。 */
  public begin_execution(lease: RuntimeLease, command?: AgentInputCommandSpec): AgentExecution {
    const execution: AgentExecution = {
      lease,
      controller: new AbortController(),
      stop_reason: null,
      ...(command === undefined ? {} : { command }),
      roundId: null,
      phase: "preparing",
      acceptance: null,
      recoveryUsed: false,
      recoveryTask: null,
      batchStopped: false,
      filesExported: false,
    };
    this.execution = execution;
    return execution;
  }

  /** 模型仅在用户发起请求前配置，打开历史不要求凭据或供应商仍存在。 */
  private require_model(): Model<Api> {
    if (this.model === null) throw new AppError("runtime.internal_invariant");
    return this.model;
  }

  /** 历史读取和实时提交使用同一缓存及投影。订阅本身不会回放旧记录。 */
  private async restore_records(): Promise<Conversation | undefined> {
    const storage = this.options.storage;
    const restore = async <T>(
      read: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>,
      accept: (record: T) => void,
    ): Promise<void> => {
      let cursor: Cursor | undefined;
      do {
        const page = await read(cursor);
        for (const record of page.items) accept(record);
        cursor = page.next;
      } while (cursor !== undefined);
    };
    this.state =
      (await this.harness.snapshot(AgentChatDoc, this.options.documentKey, BACKGROUND_CONTEXT)) ??
      AgentChatDoc.definition.initial(null);
    const active = this.state.activeConversationId;
    if (active === null) return undefined;
    const conversation = await this.harness.conversation(active, BACKGROUND_CONTEXT);
    if (conversation === undefined) throw new AppError("file.invalid_structure");
    const candidates = new Map<ConversationId, ConversationRecord>();
    await restore(
      (cursor) => storage.scanConversations({}, RESTORE_SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT),
      (record) => candidates.set(record.id, record),
    );
    let root = active; // 累计用量覆盖活动分支所属的整棵对话树（含分叉与 task-owned 子会话）。
    for (
      let parent = candidates.get(root)?.parent;
      parent !== undefined;
      parent = candidates.get(root)?.parent
    )
      root = parent.conversationId;
    const sorted = [...candidates.values()].sort((a, b) => a.id - b.id);
    const subagentIds: ConversationId[] = [];
    for (const record of sorted) {
      if (
        record.id === root ||
        (record.parent !== undefined && this.view.conversations.has(record.parent.conversationId))
      ) {
        this.view.conversations.set(record.id, record);
      }
    }
    for (const record of sorted) {
      if (record.owner !== undefined && this.view.conversations.has(record.owner.conversationId)) {
        subagentIds.push(record.id);
      }
    }
    await restore(
      (cursor) => storage.scanSubmissions({}, RESTORE_SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT),
      (record) => {
        if (this.view.conversations.has(record.conversationId))
          this.view.submissions.set(record.id, record);
      },
    );
    await restore(
      (cursor) =>
        storage.scanTasks(
          { kind: CompactionTask.definition.name },
          RESTORE_SCAN_PAGE_SIZE,
          cursor,
          BACKGROUND_CONTEXT,
        ),
      (record) => {
        if (this.view.conversations.has(record.conversationId))
          this.view.compactions.set(record.id, record);
      },
    );
    await restore(
      (cursor) =>
        storage.scanEntries(
          { conversationId: active },
          RESTORE_SCAN_PAGE_SIZE,
          cursor,
          BACKGROUND_CONTEXT,
        ),
      (record) => this.view.records.set(record.id, record),
    );
    // 历史子代理只扫描首条起始元数据与末条终态条目，完整正文留到用户点击时按需读取。
    for (const subId of subagentIds) {
      const first = await storage.scanEntries(
        { conversationId: subId, order: "ascending" },
        1,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const start = read_agent_subagent_start(first.items[0]);
      if (start === undefined) continue;
      this.view.register_subagent_start(subId, start);
      const last = await storage.scanEntries(
        { conversationId: subId, order: "descending" },
        1,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const end = read_agent_subagent_end(last.items[0]);
      if (end !== undefined) this.view.register_subagent_end(subId, end);
    }
    const allTreeIds = [...this.view.conversations.keys(), ...subagentIds];
    for (const id of allTreeIds) {
      // 由 SDK 统一迁移并缓存文档，下一次提交可直接复用快照；子会话用量一并计入总消耗。
      const usage = await this.harness.snapshot(UsageDoc, id, BACKGROUND_CONTEXT);
      if (usage !== undefined) this.view.pendingUsages.set(id, usage);
      const provider = await this.harness.snapshot(ProviderDoc, id, BACKGROUND_CONTEXT);
      if (provider !== undefined) this.sessionConversations.set(provider.sessionId, id);
    }
    await this.observe_live(active);
    return conversation;
  }

  /** 结算上次遗留的产品状态，并同步历史投影。 */
  private async recover(): Promise<void> {
    const { rounds, queue } = this.state;
    const needs_recovery =
      Object.values(rounds).some((round) => round.status === "running") ||
      new AgentInputQueue(queue).needs_recovery;
    if (needs_recovery) {
      await this.harness.commit(async (tx) => {
        const state = await tx.doc(AgentChatDoc, this.options.documentKey, null);
        for (const round of Object.values(state.rounds)) {
          if (round.status !== "running") continue;
          round.status = "stopped";
          round.endedAt = Date.now();
        }
        new AgentInputQueue(state.queue).recover();
      }, BACKGROUND_CONTEXT);
    }
    this.schedule_refresh();
    await this.flush();
  }

  /** 工程写入的原子边界取自 SDK 当前工具轮次，避免依赖时间线刷新时机。 */
  public get can_stop(): boolean {
    return !this.view.live.tools?.some(
      (tool) => tool.name === "workspace_apply" && tool.status !== "done",
    );
  }
  /** 读取已提交队列，只有事务草稿提供写入口。 */
  public get queue(): Pick<AgentInputQueue, "is_paused" | "has_items" | "read_snapshot"> {
    return new AgentInputQueue(this.state.queue);
  }
  /** 产品事实只经 `Harness` 事务写入，返回前同步公开投影。 */
  public async change(change: (state: AgentChatData) => void): Promise<void> {
    this.assert_usable();
    await this.harness.commit(async (tx) => {
      change(await tx.doc(AgentChatDoc, this.options.documentKey, null));
    }, BACKGROUND_CONTEXT);
    await this.flush();
  }
  /** 队列规则直接操作事务草稿，失败时由 `Harness` 原子回滚。 */
  public async change_queue<T>(
    change: (queue: AgentInputQueue) => T,
    command?: AgentInputCommandSpec,
  ): Promise<T> {
    this.assert_usable();
    const result = await this.harness.commit(async (tx) => {
      const state = await tx.doc(AgentChatDoc, this.options.documentKey, null);
      const value = change(new AgentInputQueue(state.queue));
      if (command !== undefined) record_accepted_command(state, command);
      return value;
    }, BACKGROUND_CONTEXT);
    await this.flush();
    return result;
  }

  /** 判断目标分支的 SDK 模型配置是否已与当前请求一致，避免重复写库。 */
  private is_agent_configured(conversationId: ConversationId, agent: AgentModelSelection): boolean {
    const current = this.configured_agent;
    return (
      current !== null &&
      current.conversationId === conversationId &&
      current.provider === agent.model.provider &&
      current.modelId === agent.model.id &&
      current.thinkingLevel === agent.thinkingLevel
    );
  }

  /** 记录分支已提交的 SDK 模型配置。 */
  private record_configured_agent(
    conversationId: ConversationId,
    agent: AgentModelSelection,
  ): void {
    this.model = agent.model;
    this.configured_agent = {
      conversationId,
      provider: agent.model.provider,
      modelId: agent.model.id,
      thinkingLevel: agent.thinkingLevel,
    };
  }

  /** 后续请求采用新模型，配置未变时直接复用当前分支快照。 */
  public async configure(model: Model<Api>, thinkingLevel: ModelThinkingLevel): Promise<void> {
    this.assert_usable();
    const agent: AgentModelSelection = { model, thinkingLevel };
    if (this.is_agent_configured(this.conversation.id, agent)) {
      this.model = model;
      return;
    }
    await this.conversation.configure(
      { model: { provider: model.provider, modelId: model.id }, thinkingLevel },
      BACKGROUND_CONTEXT,
    );
    this.record_configured_agent(this.conversation.id, agent);
    await this.flush();
  }

  /** 同一提交记录 SDK 受理、按需模型配置与产品事实；事务外才取得可等待的句柄。 */
  private async commit_input(
    conversation: Conversation,
    execution: AgentExecution,
    admit: (tx: Tx, state: AgentChatData) => Promise<SubmissionId>,
    change?: (state: AgentChatData) => void,
    agent?: AgentModelSelection,
  ): Promise<Submission> {
    const { command } = execution;
    const context = withAbortSignal(execution.controller.signal, BACKGROUND_CONTEXT);
    const id = await this.harness.commit(async (tx) => {
      execution.controller.signal.throwIfAborted();
      const state = await tx.doc(AgentChatDoc, this.options.documentKey, null);
      // SDK 受理先读取回执与历史边界，必须在事务首次表写入之前调用。
      const id = await admit(tx, state);
      if (agent !== undefined && !this.is_agent_configured(conversation.id, agent)) {
        await configure_agent(tx, conversation.id, {
          model: { provider: agent.model.provider, modelId: agent.model.id },
          thinkingLevel: agent.thinkingLevel,
        });
      }
      change?.(state);
      if (command !== undefined) {
        record_accepted_command(state, command);
        // 助手修订直接提交历史，只有用户修订经过 SDK 输入受理。
        if (command.kind === "revise") switch_branch(state, conversation.id);
      }
      return id;
    }, context);
    this.conversation = conversation;
    if (agent !== undefined) this.record_configured_agent(conversation.id, agent);
    delete execution.command;
    const submission = await this.harness.submission(id, BACKGROUND_CONTEXT);
    if (submission === undefined) throw new Error("Missing committed submission");
    return submission;
  }

  /** 普通输入建立轮次，隐藏输入延续已有轮次。 */
  public async submit(
    message: AgentMessageInput,
    prepared: PreparedAgentMessage,
    execution: AgentExecution,
    delivery: "round" | "hidden",
    { queuedId = null, conversation = this.conversation, agent, change }: AgentSubmitOptions = {},
  ): Promise<Submission> {
    this.assert_usable();
    const requestId = uuidv7();
    if (delivery === "round") execution.roundId = requestId;
    if (execution.roundId === null) throw new Error("Agent execution has no round");
    const input: AgentInputRecord = { roundId: execution.roundId, message, delivery };
    const submission = await this.commit_input(
      conversation,
      execution,
      async (tx, state) => {
        if (delivery === "round") {
          // 新轮次从受理前的分支末尾修订，SDK 同时解析祖先切点。
          const checkpoint = (await tx.latestEntryId(conversation.id))!;
          state.rounds[requestId] = {
            status: "running",
            checkpoint,
            endedAt: null,
            averageTokensPerSecond: null,
          };
        }
        const id = await conversation.admit(tx, {
          type: "input",
          content: [{ type: "text", text: prepared.text }, ...prepared.images],
          requestId,
          entry: { kind: AGENT_INPUT_ENTRY_KIND, data: input },
          whenBusy: "reject",
        });
        if (queuedId !== null) new AgentInputQueue(state.queue).commit_send(queuedId);
        return id;
      },
      change,
      agent,
    );
    const log_scope = this.log_scope(conversation.id);
    if (delivery === "round")
      this.log.begin_run(requestId, queuedId === null ? "prompt" : "queued");
    this.log.handle_event(
      {
        type: "message_start",
        message: {
          role: "user",
          content: [{ type: "text", text: prepared.text }, ...prepared.images],
          timestamp: Date.now(),
        },
      },
      log_scope,
    );
    await this.flush();
    return submission;
  }

  /** 可答上下文直接继续；纯文本截断等情况需要明确的后续指令。 */
  public async continue_round(
    execution: AgentExecution,
    change: (state: AgentChatData) => void,
    agent?: AgentModelSelection,
  ): Promise<Submission> {
    const conversation = this.conversation;
    // SDK 会补齐缺失的工具结果，公开时间线无法判定是否可直接继续。
    const view = await conversation.context(BACKGROUND_CONTEXT);
    const last = view.messages.findLast((message) => message.role !== "system");
    if (last?.role !== "user" && last?.role !== "toolResult") {
      const text = this.options.continueText();
      return this.submit({ text }, { text, images: [] }, execution, "hidden", {
        agent,
        change,
      });
    }
    const submission = await this.commit_input(
      conversation,
      execution,
      (tx) => conversation.admit(tx, { type: "continue" }),
      change,
      agent,
    );
    await this.flush();
    return submission;
  }

  /** 迟到 Hook 只携带原任务身份，恢复事件不能跨执行或在取消后生效。 */
  private owns_execution(execution: AgentExecution | undefined): execution is AgentExecution {
    return (
      execution !== undefined &&
      execution === this.execution &&
      !execution.controller.signal.aborted &&
      !this.sealed
    );
  }

  /** 有效模型进展、新轮次和首次入历史的即时输入重置连续失败额度。 */
  private reset_recovery(execution: AgentExecution | undefined): void {
    if (this.owns_execution(execution)) execution.recoveryUsed = false;
  }

  /** SDK 溢出压缩记入同一额度，产品截断恢复在已有消耗时终止。 */
  private consume_recovery(
    execution: AgentExecution | undefined,
    reason: "length" | "overflow",
  ): void {
    if (!this.owns_execution(execution)) return;
    if (reason === "length" && execution.recoveryUsed)
      throw new Error("Truncated response recovery failed after one compact-and-retry attempt.");
    execution.recoveryUsed = true;
  }

  /** Hook 只登记恢复，摘要与下一次输入等 SDK 当前任务收尾后处理。 */
  private register_recovery(
    execution: AgentExecution | undefined,
    message: AssistantMessage,
    task: TaskId,
  ): void {
    if (
      !this.owns_execution(execution) ||
      !isRecoverableLength(message, this.require_model().maxTokens)
    )
      return;
    execution.recoveryTask = task;
  }

  /** 等待当前全部 SDK 生成，只在异常截断时接管一次恢复。 */
  public async run(accepted: Submission, execution: AgentExecution): Promise<void> {
    let current = accepted;
    const firstSubmission = accepted.id;
    try {
      for (;;) {
        const settled = await current.wait(BACKGROUND_CONTEXT);
        await this.conversation.waitForIdle(BACKGROUND_CONTEXT);
        await this.flush();
        this.assert_usable();
        if (execution.controller.signal.aborted) return;
        const runFailure = this.view.live.runFailure;
        const unanswered =
          settled.status === "unanswered"
            ? settled
            : runFailure?.inputs.includes(current.id)
              ? runFailure
              : undefined;
        if (unanswered !== undefined) {
          const failure = this.view.live.compactionFailure;
          if (failure !== undefined && failure.taskId >= firstSubmission) {
            const task = this.view.compactions.get(failure.taskId);
            if (task !== undefined) {
              const result = read_agent_compaction_result(task, this.view.submissions);
              if (result.status === "error") throw result.error;
            }
          }
          throw new Error(
            typeof unanswered.detail === "string" ? unanswered.detail : unanswered.reason,
          );
        }
        const recovery = execution.recoveryTask;
        if (recovery === null) break;
        execution.recoveryTask = null; // 隐藏输入可登记下一次恢复。
        current = await this.recover_length(recovery, execution);
      }
    } finally {
      execution.phase = "settling";
    }
  }

  /** SDK 结算后排除截断贡献，压缩后用隐藏输入延续轮次。 */
  private async recover_length(recovery: TaskId, execution: AgentExecution): Promise<Submission> {
    const task = await this.harness.waitForTask(recovery, BACKGROUND_CONTEXT);
    const result = task.state.outcome;
    if (
      result.status !== "completed" ||
      !is_json_record(result.result) ||
      typeof result.result.entryId !== "number"
    )
      throw new Error("Truncated response has no committed entry");
    const entryId = result.result.entryId as EntryId;
    await this.harness.commit(
      (tx) =>
        tx.appendEntry(this.conversation.id, {
          kind: "linguagacha.context-edit",
          edits: [{ target: entryId, action: "omit" }],
        }),
      BACKGROUND_CONTEXT,
    );
    this.consume_recovery(execution, "length");
    execution.phase = "compacting";
    const compacted = await this.compact("length", execution);
    if (compacted.status === "error") throw compacted.error;
    if (compacted.status === "stopped") execution.controller.signal.throwIfAborted();
    if (compacted.status !== "success")
      throw new Error("Truncated response recovery could not compact history.");
    execution.controller.signal.throwIfAborted();
    execution.phase = "running";
    const text = this.options.continueText();
    return this.submit({ text }, { text, images: [] }, execution, "hidden");
  }

  /** 摘要任务结束与摘要写入均完成后，才允许产品轮次继续。 */
  public async compact(
    reason: "manual" | "length",
    execution: AgentExecution,
  ): Promise<AgentCompactionResult> {
    this.assert_usable();
    execution.controller.signal.throwIfAborted();
    this.compactionReason = reason;
    this.options.onChange();
    try {
      const id = await this.conversation.compact(
        undefined,
        withAbortSignal(execution.controller.signal, BACKGROUND_CONTEXT),
      );
      await this.flush();
      const task = await this.harness.waitForTask(id, BACKGROUND_CONTEXT);
      const outcome = task.state.outcome;
      if (outcome.status === "completed" && outcome.result.submissionId !== undefined) {
        const submitted = await this.harness.submission(
          outcome.result.submissionId,
          BACKGROUND_CONTEXT,
        );
        await submitted?.wait(BACKGROUND_CONTEXT);
      }
      await this.flush();
      return read_agent_compaction_result(task, this.view.submissions);
    } finally {
      this.options.onChange();
    }
  }

  /** 只结算仍在运行的轮次，出队预检的取消不能改写上一轮结果。 */
  public async finish_round(
    execution: AgentExecution,
    status: Extract<AgentEntryStatus, "success" | "error" | "stopped">,
    average: number | null,
  ): Promise<void> {
    const roundId = execution.roundId;
    if (roundId === null) return;
    await this.change((state) => {
      const round = state.rounds[roundId];
      if (round !== undefined && round.status === "running") {
        round.status = status;
        round.endedAt = Date.now();
        round.averageTokensPerSecond = average;
      }
    });
  }
  /** 等待 SDK 取消回执与副作用退出，队列去向由运行拥有者决定。 */
  public async stop(): Promise<void> {
    if (this.sealed) return this.close();
    await this.conversation.abort(BACKGROUND_CONTEXT);
    await this.flush();
  }
  /** 下一轮的起点界定完整前缀，工具结果与隐藏恢复输入一起继承。 */
  public async fork_round(roundId: string, command?: AgentInputCommandSpec): Promise<void> {
    await this.flush();
    const entries = this.entries;
    const index = entries.findIndex(
      (entry) =>
        entry.kind === "user_message" && entry.delivery === "round" && entry.id === roundId,
    );
    const user = entries[index];
    const nextIndex = entries.findIndex(
      (entry, position) =>
        position > index && entry.kind === "user_message" && entry.delivery === "round",
    );
    const end = nextIndex < 0 ? entries.length : nextIndex;
    if (
      index < 0 ||
      user?.status === "running" ||
      !entries
        .slice(index + 1, end)
        .some(
          (entry) =>
            entry.kind === "assistant_message" &&
            entry.parts.some((part) => part.kind === "text" && part.text.trim() !== ""),
        )
    )
      throw new AppError("request.validation_failed");
    const checkpoint =
      nextIndex < 0
        ? this.view.branch_records().at(-1)!.id
        : this.state.rounds[entries[nextIndex]!.id]!.checkpoint;
    this.conversation = await this.conversation.fork(
      checkpoint,
      {
        ownership: { kind: "ownerless" },
        init: async (tx, id) => {
          const state = await tx.doc(AgentChatDoc, this.options.documentKey, null);
          switch_branch(state, id);
          if (command !== undefined) record_accepted_command(state, command);
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.configured_agent = null; // 分叉沿用历史检查点的配置，后续请求按需重新核对。
    this.schedule_refresh();
    await this.flush();
  }

  /** 候选分支从目标轮次开始前分叉并固定本轮配置，输入受理后才替换活动历史。 */
  public async fork_user_revision(
    entry: AgentEntry,
    model: Model<Api>,
    thinkingLevel: ModelThinkingLevel,
  ): Promise<Conversation> {
    if (entry.kind !== "user_message" || entry.delivery !== "round")
      throw new AppError("request.validation_failed");
    const conversation = await this.conversation.fork(
      this.state.rounds[entry.id]!.checkpoint,
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: model.provider, modelId: model.id }, thinkingLevel },
      },
      BACKGROUND_CONTEXT,
    );
    this.record_configured_agent(conversation.id, { model, thinkingLevel });
    return conversation;
  }

  /** 预检后的修订通过分叉替换活动历史，产品队列和 `doing` 跨分叉保留。 */
  public async revise_assistant(
    entry: AgentEntry,
    text: string,
    command?: AgentInputCommandSpec,
  ): Promise<void> {
    const records = this.view.branch_records();
    // 人工修订定位不可变 SDK 正文，保留原始供应商元数据。
    const index = records.findLastIndex(
      (record) => assistant_entry_id(record.byTaskId, record.id) === entry.id,
    );
    if (entry.kind !== "assistant_message" || index < 1)
      throw new AppError("request.validation_failed");
    const original = records[index]!.model?.findLast((message) => message.role === "assistant");
    if (original === undefined) throw new AppError("request.validation_failed");
    const checkpoint = records[index - 1]!.id;
    this.conversation = await this.conversation.fork(
      checkpoint,
      {
        ownership: { kind: "ownerless" },
        init: async (tx, id) => {
          const state = await tx.doc(AgentChatDoc, this.options.documentKey, null);
          state.activeConversationId = id;
          if (command !== undefined) record_accepted_command(state, command);
          await tx.appendEntry(AssistantEntry, id, {
            model: [
              {
                role: "assistant",
                content: [{ type: "text", text }],
                // 人工修订沿用历史消息的来源元数据，重开后也无需解析当前模型或认证。
                api: original.api,
                provider: original.provider,
                model: original.model,
                stopReason: "stop",
                timestamp: Date.now(),
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
              },
            ],
          });
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.configured_agent = null; // 分叉沿用历史检查点的配置，后续请求按需重新核对。
    this.schedule_refresh();
    await this.flush();
  }
  /** 在调用方工具任务所有权下运行一次性子代理会话，完成后释放独占资源并返回结构化结果。 */
  public async run_subagent(options: {
    prompt: string;
    batchIndex: number;
    api: ToolExecutionApi;
    persona: AgentSubagentPersonaId;
    workDir: string;
    workDirAbs: string;
    signal: AbortSignal;
    model?: AgentChatModelBinding | null; // 当前轮次固化的模型绑定，缺省时回退已提交状态
    finishSpeed?: (subagentId: string) => number | null;
  }): Promise<AgentSubagentToolResult> {
    this.assert_usable();
    const { prompt, batchIndex, api, persona, workDir, workDirAbs, signal, model, finishSpeed } =
      options;
    signal.throwIfAborted();
    const taskRecord = await api.getTask(api.taskId, withAbortSignal(signal, BACKGROUND_CONTEXT));
    const taskInput = taskRecord?.input as ToolTaskInput | undefined;
    if (taskInput === undefined || taskInput.kind !== "model") {
      throw new AppError("runtime.internal_invariant");
    }
    const createdAt = Date.now();
    const startData: AgentSubagentStartData = {
      persona,
      workDir,
      toolCallId: api.callId,
      batchIndex,
      parentConversationId: api.conversationId,
      assistantEntryId: taskInput.assistant,
      prompt,
      createdAt,
      model: model === undefined ? this.state.model : model,
    };
    const instructions = [
      `你的专属可写工作目录为：\`${workDir}\`（绝对路径：\`${workDirAbs}\`，脚本内可通过 \`ws.workDirectory\` 读取）。`,
      "全部自建脚本、中间文件与产出必须写在该目录内，严禁改动外部路径。",
    ].join("\n");
    const subContext = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const subConv = await this.harness.createConversation(
      {
        ownership: { kind: "task", taskId: api.taskId },
        agent: {
          extensions: [this.subagentExtension, this.commonExtension],
          instructions,
          maxTurns: AGENT_SUBAGENT_MAX_TURNS,
        },
        init: async (tx, id) => {
          await tx.appendEntry(id, {
            kind: AGENT_SUBAGENT_START_ENTRY_KIND,
            data: startData,
          });
        },
      },
      subContext,
    );
    const provider = await this.harness.snapshot(ProviderDoc, subConv.id, BACKGROUND_CONTEXT);
    const providerSessionId = provider?.sessionId;
    if (providerSessionId !== undefined) {
      this.sessionConversations.set(providerSessionId, subConv.id);
    }
    const subView = new AgentSubagentView(subConv.id, startData);
    this.view.attach_live_subagent(subView);
    const liveObs = await this.harness.observeDoc(
      LiveDoc,
      subConv.id,
      {
        advance: (call) => {
          if (call.kind === "value" && !this.closed) {
            subView.live = call.value;
            this.schedule_refresh();
          }
        },
        end: (end) => {
          if (end.kind === "listener_error") this.fail_projection(end.error);
        },
      },
      BACKGROUND_CONTEXT,
    );
    if (liveObs !== undefined) {
      subView.live = liveObs.value;
      this.subagentLiveObservations.set(subConv.id, () => liveObs.detach());
    }
    this.schedule_refresh();
    await this.flush();

    let endStatus: Exclude<AgentEntryStatus, "running"> = "error"; // 结算前默认故障态，正常结束或取消后覆写
    try {
      const submission = await subConv.submit(
        {
          type: "input",
          content: [{ type: "text", text: prompt }],
          whenBusy: "reject",
        },
        subContext,
      );
      this.log.handle_event(
        {
          type: "message_start",
          message: {
            role: "user",
            content: [{ type: "text", text: prompt }],
            timestamp: createdAt,
          },
        },
        this.log_scope(subConv.id),
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      await subConv.waitForIdle(BACKGROUND_CONTEXT);
      await this.flush();
      if (signal.aborted) {
        endStatus = "stopped";
        signal.throwIfAborted();
      }

      const live = subView.live;
      const runFailure = live.runFailure;
      const unanswered =
        settled.status === "unanswered"
          ? settled
          : runFailure?.inputs.includes(submission.id)
            ? runFailure
            : undefined;
      let status: AgentSubagentToolResult["status"] = "completed";
      let errorMessage: string | undefined;
      if (unanswered !== undefined) {
        if (unanswered.reason === "turn_limit") {
          status = "turn_limit";
        } else if (unanswered.reason === "aborted") {
          status = "stopped";
        } else {
          status = "failed";
          errorMessage =
            typeof unanswered.detail === "string" ? unanswered.detail : unanswered.reason;
        }
      }
      endStatus = status === "failed" ? "error" : status === "stopped" ? "stopped" : "success";
      const rawText = subView.extract_final_text();
      const { text, truncated } = truncate_utf8_text(rawText, AGENT_SUBAGENT_RESULT_MAX_BYTES);
      let resultFile: string | undefined;
      if (truncated) {
        resultFile = `${workDir}/result.md`;
        await default_native_fs.write_file(path.join(workDirAbs, "result.md"), rawText);
      }
      return {
        status,
        agent: persona,
        work_dir: workDir,
        result: text,
        ...(resultFile === undefined ? {} : { result_file: resultFile, truncated: true }),
        ...(errorMessage === undefined ? {} : { error: errorMessage }),
      };
    } catch (error) {
      if (is_agent_cancellation(error, signal)) endStatus = "stopped";
      throw error;
    } finally {
      const endData: AgentSubagentEndData = {
        status: endStatus,
        endedAt: Date.now(),
        averageTokensPerSecond: finishSpeed?.(subView.id) ?? null,
      };
      // 在摘除活跃视图前落盘终态与均速，使前端在途视图收到终帧且重开后一致回放。
      let endCommitted = false; // 记录终态条目是否已成功落盘，未落盘时由内存回落兜底
      if (!this.closed && !this.sealed) {
        try {
          await this.harness.commit(async (tx) => {
            await tx.appendEntry(subConv.id, {
              kind: AGENT_SUBAGENT_END_ENTRY_KIND,
              data: endData,
            });
          }, BACKGROUND_CONTEXT);
          await this.flush();
          endCommitted = true;
        } catch (error) {
          this.report_failure("cleanup", error);
        }
      }
      if (!endCommitted) {
        subView.apply_end(endData);
        this.view.register_subagent_end(subConv.id, endData);
      }
      this.subagentLiveObservations.get(subConv.id)?.();
      this.subagentLiveObservations.delete(subConv.id);
      this.view.detach_live_subagent(subConv.id, this.execution?.controller.signal.aborted);
      // 清理短命子会话仅属运行期的前缀与映射，避免长对话反复派发导致内存累积。
      this.historyBoundaries.delete(subConv.id);
      const prefixHead = `${subConv.id}\0`;
      for (const key of this.requestImagePrefixes.keys()) {
        if (key.startsWith(prefixHead)) this.requestImagePrefixes.delete(key);
      }
      if (providerSessionId !== undefined) this.sessionConversations.delete(providerSessionId);
      this.schedule_refresh();
      if (providerSessionId !== undefined) {
        await this.options.onCloseProviderSession?.(providerSessionId).catch((error: unknown) => {
          this.report_failure("cleanup", error);
        });
      }
    }
  }

  /** 读取任意活跃或历史子代理的完整只读时间线与运行指标快照。 */
  public async read_subagent_snapshot(
    chatId: string,
    id: string,
    tokenSpeed: AgentTokenSpeedSnapshot = null,
  ): Promise<AgentSubagentSnapshot> {
    this.assert_usable();
    const conversationId = parse_subagent_conversation_id(id);
    const start = this.view.subagentStarts.get(conversationId);
    if (start === undefined) throw new AppError("file.not_found");
    const liveView = this.view.liveSubagents.get(conversationId);
    const view = liveView ?? (await this.load_subagent_view(conversationId, start));
    return {
      chatId,
      model: start.model ?? this.state.model,
      context: view.context,
      usage: this.view.read_conversation_usage(conversationId),
      tokenSpeed: liveView !== undefined ? tokenSpeed : null,
      entries: view.entries,
    };
  }

  /** 读取活跃或历史子代理内工具回执的图片。 */
  public async read_subagent_tool_image(
    subagentId: string,
    entryId: string,
    index: number,
  ): Promise<Readonly<ImageContent> | undefined> {
    this.assert_usable();
    const conversationId = parse_subagent_conversation_id(subagentId);
    const liveView = this.view.liveSubagents.get(conversationId);
    if (liveView !== undefined) return liveView.read_tool_image(entryId, index);
    const start = this.view.subagentStarts.get(conversationId);
    if (start === undefined) return undefined;
    const view = await this.load_subagent_view(conversationId, start);
    return view.read_tool_image(entryId, index);
  }

  /** 查询运行中子代理专属目录与指定工具调用的条目身份，供受限 `workspace_run` 路由。 */
  public read_running_subagent(
    conversationId: ConversationId,
    callId: string,
  ): Readonly<{ workDir: string; entryId: string | undefined }> | null {
    const view = this.view.liveSubagents.get(conversationId);
    if (view === undefined) return null;
    return { workDir: view.start.workDir, entryId: view.tool_entry_id(callId) };
  }

  /** 按需扫描单个历史子会话的全部条目并投影为只读时间线。 */
  private async load_subagent_view(
    conversationId: ConversationId,
    start: AgentSubagentStartData,
  ): Promise<AgentSubagentView> {
    const records: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.options.storage.scanEntries(
        { conversationId, order: "ascending" },
        RESTORE_SCAN_PAGE_SIZE,
        cursor,
        BACKGROUND_CONTEXT,
      );
      records.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    const view = new AgentSubagentView(conversationId, start);
    view.load_records(records);
    return view;
  }

  /** 关闭即使取消提交失败也会封闭并 join 原生任务。调用者保留原始失败。 */
  public close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    this.closing = (async () => {
      const errors: unknown[] = [];
      // 仅检查内存态执行与实时投影，空闲时无需访问存储取消任务。
      const has_active_work =
        this.execution !== null ||
        this.taskExecutions.size > 0 ||
        this.view.liveSubagents.size > 0 ||
        this.view.live.generation !== undefined ||
        (this.view.live.compactions?.length ?? 0) > 0 ||
        this.view.live.tools?.some((tool) => tool.status !== "done") === true;
      try {
        // 空闲会话无在途任务，跳过 abort 避免关闭时重开 .lg 扫描提交队列。
        if (!this.sealed && has_active_work) {
          await this.conversation.abort(BACKGROUND_CONTEXT, { background: true });
          await this.flush();
        }
      } catch (error) {
        errors.push(error);
      } finally {
        this.closed = true;
        this.liveObservation?.detach();
        for (const detach of this.subagentLiveObservations.values()) detach();
        this.subagentLiveObservations.clear();
        this.unsubscribe();
        try {
          await this.harness.close(BACKGROUND_CONTEXT);
        } catch (error) {
          errors.push(error);
        } finally {
          this.taskExecutions.clear();
          this.log.finish_tools();
          this.log.flush();
        }
      }
      if (errors.length > 0) {
        if (this.failure !== undefined && !errors.includes(this.failure))
          errors.unshift(this.failure);
        throw new AggregateError(errors, "Agent session cleanup failed", { cause: errors[0] });
      }
    })();
    return this.closing;
  }

  /** 同步接收 SDK 提交，投影刷新与日志写入在回调外执行。 */
  private observe_commit(publication: CommitPublication): void {
    // 整批文档先接收，后续状态判断不依赖提交内各类 change 的排列顺序。
    for (const change of publication.changes) {
      if (change.type === "document" && change.kind === "change") {
        // kind 对应固定 token 的 JSON 契约，值为 SDK 提供的不可变提交快照。
        if (
          change.record.kind === AgentChatDoc.definition.kind &&
          change.record.key === this.options.documentKey
        ) {
          this.state = change.value as AgentChatData;
        } else if (
          change.record.kind === ProviderDoc.definition.kind &&
          change.conversationId !== undefined
        ) {
          const provider = change.value as ProviderState;
          if (typeof provider.sessionId === "string" && provider.sessionId !== "") {
            this.sessionConversations.set(provider.sessionId, change.conversationId);
          }
        }
      }
    }
    const activeConversationId = this.state.activeConversationId ?? this.conversation?.id;
    for (const change of publication.changes) {
      if (
        change.type !== "task" ||
        change.value.conversationId !== activeConversationId ||
        (change.value.kind !== GenerationTask.definition.name &&
          change.value.kind !== CompactionTask.definition.name)
      )
        continue;
      if (change.value.state.status === "terminal") this.taskExecutions.delete(change.value.id);
      else if (this.execution !== null && !this.taskExecutions.has(change.value.id))
        this.taskExecutions.set(change.value.id, this.execution);
      // 投影接收本批任务前识别首次出现的压缩，无需复制全部历史任务身份。
      if (
        change.value.kind === CompactionTask.definition.name &&
        !this.view.compactions.has(change.value.id)
      )
        this.observe_compaction(change.value);
    }
    for (const task of this.view.observe(publication)) {
      const record =
        task.conversationId === activeConversationId
          ? this.view.records.get(task.assistant)
          : this.view.liveSubagents.get(task.conversationId)?.read_record_by_id(task.assistant);
      const message = record?.model?.find((message) => message.role === "assistant");
      const call =
        message && read_agent_tool_calls(message).find((call) => call.id === task.callId);
      if (call !== undefined)
        this.log.record_tool_start(call, task.startedAt, this.log_scope(task.conversationId));
    }
    let mainContextTouched = false;
    for (const change of publication.changes) {
      if (change.type === "entry") {
        // 压缩或编辑只重置各自所属会话的前缀边界，防止子代理压缩击穿主会话提示词缓存。
        if (change.value.head !== undefined || change.value.edits?.length) {
          this.historyBoundaries.set(change.value.conversationId, Symbol());
        }
        if (change.value.conversationId === activeConversationId) mainContextTouched = true;
        for (const message of change.value.model ?? []) {
          // 工具结果是日志终态的唯一入口，校验失败和取消也由 SDK 回执封口。
          if (message.role === "toolResult")
            this.log.record_tool_result(
              change.value,
              message,
              this.execution?.stop_reason ?? undefined,
              this.log_scope(change.value.conversationId),
            );
        }
      } else if (change.type === "conversation" && change.value.owner === undefined) {
        mainContextTouched = true;
      }
    }
    if (mainContextTouched) {
      this.contextDirty = true;
    }
    this.schedule_refresh();
  }

  /** 只有活动分支的 LiveDoc 驱动运行状态；订阅初值与后续内存提交属于同一条观察线。 */
  private async observe_live(id: ConversationId): Promise<void> {
    this.liveObservation?.detach();
    const observation = await this.harness.observeDoc(
      LiveDoc,
      id,
      {
        advance: (call) => {
          if (call.kind === "value" && this.state.activeConversationId === id && !this.closed) {
            this.view.live = call.value;
            this.schedule_refresh();
          }
        },
        end: (end) => {
          if (end.kind === "listener_error") this.fail_projection(end.error);
        },
      },
      BACKGROUND_CONTEXT,
    );
    // Harness 创建和分叉会话时均建立此文档。
    if (!observation) throw new AppError("file.invalid_structure");
    this.liveObservation = { id, detach: () => observation.detach() };
    if (this.state.activeConversationId === id) this.view.live = observation.value;
  }

  /** 合并提交后的视图刷新，复用历史未变化时的上下文用量。 */
  private schedule_refresh(): void {
    this.dirty = true;
    if (
      this.refreshWork !== null ||
      this.closed ||
      this.sealed ||
      this.refreshFailure !== undefined
    )
      return;
    this.refreshWork = Promise.resolve()
      .then(async () => {
        while (this.dirty && !this.closed && !this.sealed) {
          this.dirty = false;
          this.log.flush();
          if (this.conversation === undefined) continue;
          const conversation =
            this.state.activeConversationId === this.conversation.id
              ? this.conversation
              : (await this.harness.conversation(
                  this.state.activeConversationId!,
                  BACKGROUND_CONTEXT,
                ))!;
          if (this.liveObservation?.id !== conversation.id)
            await this.observe_live(conversation.id);
          this.view.refresh(conversation.id, this.state, this.execution?.controller.signal.aborted);
          if (this.contextDirty) {
            this.context = read_agent_chat_context(this.view.branch_records());
            this.contextDirty = false;
          }
          for (const [id, reason] of this.pendingCompactionLogs)
            this.finish_compaction_log(this.view.compactions.get(id)!, reason);
          this.options.onChange();
        }
      })
      .catch((error) => {
        if (!this.sealed) this.fail_projection(error);
        else this.refreshFailure ??= error;
      })
      .finally(() => {
        this.refreshWork = null;
        if (this.dirty && !this.closed && !this.sealed && this.refreshFailure === undefined)
          this.schedule_refresh();
      });
  }
  /** 命令回执等待公开投影追上全部已观察提交。 */
  public async flush(): Promise<void> {
    while (this.refreshWork !== null) await this.refreshWork;
    if (this.refreshFailure !== undefined) throw this.refreshFailure;
    this.log.flush();
  }
  /** 故障实例只允许等待退出，已有提交由重开后的回执核对。 */
  public assert_usable(): void {
    if (this.sealed || this.closing !== null)
      throw new Error("Agent session closed", { cause: this.failure });
    if (this.refreshFailure !== undefined) throw this.refreshFailure;
  }

  /** SDK 回调和异步投影失败均可能发生在常规日志刷新之外。 */
  private report_failure(operation: "sdk" | "cleanup", error: unknown, report?: ReportInfo): void {
    this.log.report_failure(operation, error, report);
    this.log.flush();
  }

  /** 投影失去可信修订时停止实例，异步关闭避开 SDK 的同步提交回调。 */
  private seal(): void {
    if (this.sealed) return;
    this.sealed = true;
    this.failedRound = this.execution?.roundId ?? null;
    this.failedAt = Date.now();
    this.execution?.controller.abort();
    this.options.onClosing?.(this);
  }

  /** 投影异常时立即封闭实例并异步收尾，避免在 SDK 同步提交回调内重入关闭。 */
  private fail_projection(error: unknown): void {
    this.refreshFailure ??= error;
    this.failure ??= error;
    this.seal();
    this.report_failure("cleanup", error);
    void Promise.resolve()
      .then(() => this.close())
      .catch((cleanup) =>
        this.report_failure(
          "cleanup",
          new AggregateError([error, cleanup], "Agent projection and cleanup failed", {
            cause: error,
          }),
        ),
      );
  }
  /** 每个原生压缩任务只记录一次起止，手动任务附带产品触发原因。 */
  private observe_compaction(task: TaskRecord<JsonValue, JsonValue, JsonValue>): void {
    const nativeReason = read_json_string(read_json_record(task.input)["reason"], "manual");
    const reason = nativeReason === "manual" ? this.compactionReason : nativeReason;
    // 日志包含切点选择尝试，公开条目的起点由 `beforeCompact` 单独记录。
    this.log.handle_event({ type: "compaction_start", reason, task_id: task.id });
    this.pendingCompactionLogs.set(task.id, reason);
  }

  /** SDK 任务可先于摘要写入结束，提交回执到达后才发布日志终态。 */
  private finish_compaction_log(
    task: TaskRecord<JsonValue, JsonValue, JsonValue>,
    reason: string,
  ): void {
    const result = read_agent_compaction_result(task, this.view.submissions);
    const { status } = result;
    if (status === "running" || task.state.status !== "terminal") return;
    this.pendingCompactionLogs.delete(task.id);
    const outcome = task.state.outcome;
    const error = result.status === "error" ? result.error : undefined;
    this.log.handle_event({
      type: "compaction_end",
      reason,
      task_id: task.id,
      status,
      ...(outcome.status === "aborted" && this.execution?.stop_reason != null
        ? { stop_reason: this.execution.stop_reason }
        : {}),
      ...(error === undefined
        ? {}
        : {
            error,
            level: outcome.status === "orphaned" ? ("error" as const) : ("warning" as const),
          }),
    });
  }
}

/** 校验并解析子代理路由传入的正整数会话身份。 */
function parse_subagent_conversation_id(raw: string): ConversationId {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new AppError("request.validation_failed");
  }
  return value as ConversationId;
}
