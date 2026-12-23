import type { AcpService } from "../acp/acp-service";
import { create_agent_batch_llm_request_tool } from "./tools/batch-llm-request";
import { format_search_prompt } from "./search/description";
import { create_search_port, resolve_agent_search_model } from "./search/request";
import {
  BatchRequestCompletionError,
  type BatchRequestService,
} from "../batch-request/batch-request-service";
import { AgentCompactionError } from "./agent-compaction";
import { randomUUID } from "node:crypto";
import type { ProjectDatabase } from "../database/database-operations";
import type { AgentChatStorage, AgentChatRecord } from "../database/agent-chat-storage";
import { create_agent_workspace_apply_tool } from "./tools/workspace-apply";
import type { AgentFile, AgentDocument } from "../../shared/agent-workspace-file";
import type { AgentSkillsService } from "./agent-skills-service";
import type { AgentFilesResponse } from "../../shared/agent-reference";
import type { AgentImageService } from "./agent-image-service";
import type { AgentFileAttachment } from "../../shared/agent";
import { prepare_agent_message, type PreparedAgentMessage } from "./agent-message-input";
import { BatchTaskCompletionError } from "../batch-task/batch-task-runtime";
import type { ModelConfig } from "../../domain/model";
import type { BatchTranslationSelection } from "../../domain/batch-translation";
import type { ModelProviderCatalogReader } from "../llm/model-capability";
import { create_agent_batch_item_translation_tool } from "./tools/batch-item-translation";
import type { ConversationId, Storage, ToolExecutionApi } from "@earendil-works/pi-durable";
import { type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { isDeepStrictEqual } from "node:util";
import {
  AgentChat,
  type AgentExecution,
  type AgentInputCommandSpec,
  type AgentSubmitOptions,
} from "./agent-chat";

import { resolve_app_locale } from "../../domain/app-language";
import { is_json_record, type JsonRecord } from "../../domain/json";
import {
  AGENT_CHAT_EVENT_TOPIC,
  AGENT_INPUT_COMMAND_ID_LIMIT,
  normalize_agent_message_input,
  normalize_agent_revision_request,
  type AgentWorkspaceLinkResult,
  type AgentCommandAck,
  type AgentInputCommandKind,
  type AgentInputCommandAck,
  type AgentTokenSpeedSnapshot,
  type AgentRunOutputSnapshot,
  type AgentCompletedRoundSnapshot,
  type AgentMessageInput,
  type AgentQueuedInput,
  type AgentChatChange,
  type AgentChatEvent,
  type AgentChatModelBinding,
  type AgentChatSnapshot,
  type AgentSkillSnapshot,
  type AgentUsageSnapshot,
} from "../../shared/agent";
import type {
  AgentSubagentMetrics,
  AgentSubagentSnapshot,
  AgentSubagentSummary,
} from "../../shared/agent-subagent";
import * as AppErrors from "../../shared/error";
import { format_i18n_message } from "../../shared/i18n";
import type { AppPathService } from "../app/app-path-service";
import type { AppSettingService } from "../app/app-setting-service";
import type { LogWriter } from "../log/log-manager";
import type { AgentWorkspaceDirectories } from "./workspace/directories";
import { random_id } from "../../shared/utils/identifier";
import type { ProjectOperationGate } from "../runtime-operation-gate";
import { AgentQuestionCoordinator } from "./agent-question";
import {
  register_agent_model,
  resolve_agent_batch_model,
  resolve_agent_model_binding,
} from "./agent-model";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import { create_agent_read_skill_tool } from "./tools/read-skill";
import { create_agent_ask_user_tool } from "./tools/ask-user";
import { AgentInputQueue } from "./agent-input-queue";
import type { AgentWorkspacePort } from "./workspace/service";
import { format_agent_workspace_contract_prompt } from "./workspace/contract";
import { create_agent_workspace_run_tool } from "./tools/workspace-run";
import { create_agent_subagent_tool } from "./tools/subagent";
import { AGENT_WORKSPACE_SUBAGENTS_ROOT } from "./workspace/runtime/policy";
import {
  pick_subagent_personas,
  subagent_round_entry_id,
  type AgentSubagentToolResult,
} from "./agent-subagent";
import { format_agent_skills_for_system_prompt } from "./agent-skills";
import {
  insert_agent_personality,
  load_agent_personality,
  load_agent_subagent_prompt,
  load_agent_system_prompt,
} from "./agent-system-prompt";
import { AgentToolError, is_agent_cancellation } from "./tool-definition";

import { AgentTokenSpeed } from "./agent-token-speed";
import { AgentRuntimeLog, type AgentStopReason, type AgentLogStatus } from "./agent-runtime-log";

const AGENT_TOKEN_SPEED_PUBLISH_INTERVAL_MS = 250;
const AGENT_TOKEN_SPEED_DECIMAL_PLACES = 2;
const AGENT_RECENT_EVENTS_LIMIT = 64; // 命令回执附带增量事件的有界缓存，超出时由前端快照自愈
const AGENT_WORKSPACE_CONTRACT_PROMPT = format_agent_workspace_contract_prompt();
const EMPTY_AGENT_CONTEXT = Object.freeze({ tokens: null, compactable: false });
const EMPTY_AGENT_USAGE = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const EMPTY_AGENT_RUN_OUTPUTS: AgentRunOutputSnapshot = Object.freeze({});
const EMPTY_AGENT_SUBAGENTS: readonly AgentSubagentSummary[] = Object.freeze([]);

type AgentRunSummary = Readonly<{
  status: AgentLogStatus;
  usage: AgentUsageSnapshot;
  error?: unknown;
}>;

type AgentServiceOptions = {
  projectId: string;
  projectPath: string;
  database: Pick<ProjectDatabase, "open_agent_store">;
  directories: Pick<AgentWorkspaceDirectories, "create" | "claim" | "remove" | "schedule_prune">;
  protectedChatIds: Set<string>;
  resources: LoadedAgentResources;
  auth?: ChatGPTAuthService;
  acp?: AcpService;
  skills: Pick<
    AgentSkillsService,
    "get_current" | "get_reference_skills" | "subscribe" | "refresh"
  >;
  catalog: PiModelCatalogReader;
  providers: ModelProviderCatalogReader;
  batchRequests: Pick<BatchRequestService, "run">;
  batchTranslation: Pick<
    import("../batch-translation/batch-translation-service").BatchTranslationService,
    "run_under_agent"
  >;
  settings: Pick<AppSettingService, "read_setting">;
  userAgent: string;
  runtimeGate: ProjectOperationGate;
  workspace: AgentWorkspacePort;
  images: Pick<AgentImageService, "prepare" | "prepare_jpeg">;
  logManager: Pick<LogWriter, "scope">;
  publish: (
    topic: typeof AGENT_CHAT_EVENT_TOPIC,
    payload: AgentChatEvent & { projectId: string },
  ) => void;
  unattended: boolean; // 运行指令与提问处理共用同一模式。
};

type AgentChatFields = Pick<
  AgentChatSnapshot,
  | "chatId"
  | "state"
  | "model"
  | "pendingQuestion"
  | "inputQueue"
  | "doing"
  | "context"
  | "usage"
  | "tokenSpeed"
  | "runOutput"
  | "completedRound"
> & {
  readonly skills: readonly AgentSkillSnapshot[];
  readonly subagents: readonly AgentSubagentSummary[];
};

/** 占用完成后才能取消，命令则等待新轮次受理。 */
type QueuedInterrupt = {
  reservation: Promise<AgentQueuedInput>;
  command: AgentInputCommandSpec | undefined;
  accepted: PromiseWithResolvers<void>;
};

type AgentWork = () => Promise<void>;

/** 单个会话（主控或运行中子代理）共用的实时测速槽位。 */
type SpeedTrackerSlot = {
  tracker: AgentTokenSpeed; // 滑动窗口速率与整轮均速统计器
  updated_at: number | null; // 上次节流发布实时速率的单调时间戳
  snapshot: AgentTokenSpeedSnapshot; // 当前对外公开的实时速度快照，空闲时为 null
};

/** 调度循环持有租约，轮次各自持有取消信号。 */
type AgentRun = {
  execution: AgentExecution;
  settlement: Promise<void> | null;
  interrupt: QueuedInterrupt | null;
  outcome?: Pick<AgentRunSummary, "status" | "error">; // 跟随本次运行，释放租约后仍可读取。
};

/** 启动时加载的基础提示词、子代理提示词与默认人格。 */
type LoadedAgentResources = Readonly<{
  baseSystemPrompt: string;
  subagentPrompt: string;
  defaultPersonality: string;
}>;

/** 应用启动时读取必需资源，打开工程直接复用该快照。 */
export function load_agent_resources(
  paths: Pick<AppPathService, "get_agent_system_prompt_path">,
): LoadedAgentResources {
  return {
    baseSystemPrompt: load_agent_system_prompt(paths),
    subagentPrompt: load_agent_subagent_prompt(paths),
    defaultPersonality: load_agent_personality(paths),
  };
}

/** 产品命令协调唯一会话与运行租约。历史和公开条目来自 durable 提交。 */
export class AgentService {
  private readonly auth: ChatGPTAuthService | undefined;
  private readonly catalog: PiModelCatalogReader;
  private readonly batch_requests: AgentServiceOptions["batchRequests"];
  private readonly batch_translation: AgentServiceOptions["batchTranslation"];
  private readonly settings: AgentServiceOptions["settings"];
  private readonly skills: AgentServiceOptions["skills"];
  private readonly user_agent: string;
  private readonly runtime_gate: ProjectOperationGate;
  private readonly workspace: AgentWorkspacePort;
  private readonly images: AgentServiceOptions["images"];
  private readonly log_manager: AgentServiceOptions["logManager"];
  private readonly unsubscribe_skills: () => void;
  private readonly questions: AgentQuestionCoordinator;
  private readonly main_speed: SpeedTrackerSlot = {
    tracker: new AgentTokenSpeed(),
    updated_at: null,
    snapshot: null,
  }; // 主会话实时测速槽，跨轮次复用并在每轮启动与关闭时重置
  private readonly subagent_speeds = new Map<string, SpeedTrackerSlot>(); // 仅活跃子代理持有的独立测速槽，结算即释放
  private readonly published_subagent_metrics = new Map<string, AgentSubagentMetrics>(); // 仅缓存活跃子代理已广播指标用于变更消重
  private run_outputs: AgentRunOutputSnapshot = EMPTY_AGENT_RUN_OUTPUTS; // 冻结映射，仅属运行态；按条目 ID 隔离主控与并发子代理尾行。
  private completed_round: AgentCompletedRoundSnapshot | null = null; // 收尾前暂存结果，随空闲状态一起发布。
  private readonly store: AgentChatStorage;
  private record: AgentChatRecord | null = null;
  private pending_chat_id: string | null = null; // 首次写入前发布给前端的对话身份。
  private resetting: Promise<void> | null = null; // 快照和关闭等待新旧对话交接。
  private recovering: Promise<void> | null = null; // 首次创建与故障重接共用同一个在途操作。

  /** 空对话沿用首次写入前已发布的身份，销毁后拒绝访问旧对话。 */
  private get chat_id(): string {
    const id = this.record?.id ?? this.pending_chat_id;
    if (id === null) throw new AppErrors.AppError("runtime.disposed");
    return id;
  }
  private chat: AgentChat | null = null;
  private model_config: ModelConfig | null = null; // 当前主模型配置，供批量翻译与批量工具跟随解析
  private run: AgentRun | null = null;
  private readonly input_commands = new Map<
    string,
    { kind: AgentInputCommandKind; request: JsonRecord; work: Promise<AgentInputCommandAck> }
  >(); // 同一命令的并发回包共用受理过程
  private readonly resources: LoadedAgentResources;
  private revision = 0;
  private readonly recent_events: AgentChatEvent[] = []; // 按单调修订保存近期已发布事件，供命令回执与 SSE 幂等消重
  private disposed = false;
  private publishedFields: AgentChatFields | null = null; // 上一批已发布的控制字段，用于抑制重复通知
  private queueSnapshot?: {
    source: AgentChat["state"]["queue"] | undefined;
    canSendNow: boolean;
    value: AgentChatFields["inputQueue"];
  };

  /** 队列接续会替换当前轮次，回调按最新执行身份核对归属。 */
  private get execution(): AgentExecution | null {
    return this.run?.execution ?? null;
  }

  /** 连接工程生命周期、技能变更与提问协调器，会话事实统一提交后发布。 */
  private constructor(private readonly options: AgentServiceOptions) {
    this.store = options.database.open_agent_store(options.projectPath);
    this.resources = options.resources;
    this.auth = options.auth;
    this.catalog = options.catalog;
    this.batch_translation = options.batchTranslation;
    this.batch_requests = options.batchRequests;
    this.settings = options.settings;
    this.skills = options.skills;
    this.unsubscribe_skills = this.skills.subscribe(() => this.publish_snapshot());
    this.user_agent = options.userAgent;
    this.runtime_gate = options.runtimeGate;
    this.workspace = options.workspace;
    this.images = options.images;
    this.log_manager = options.logManager;
    // 待回答的问题只在当前工具等待期间发布，重开会话时由 SDK 取消遗留任务。
    this.questions = new AgentQuestionCoordinator(
      () => this.publish_snapshot(),
      options.unattended,
    );
  }

  /** 会话清理期间拒绝激活工作区链接。 */
  public async activate_workspace_path(request: JsonRecord): Promise<AgentWorkspaceLinkResult> {
    this.assert_workspace_available();
    return this.workspace.activate_path(is_json_record(request) ? request["path"] : undefined);
  }

  /** 文件描述绑定当前会话，旧标签不能打开新会话的同名文件。 */
  public describe_workspace_file(path: unknown): AgentFile {
    this.assert_workspace_available();
    return this.workspace.describe_file(path);
  }

  /** 请求和响应都绑定对话身份，防止旧页面读取重建后的同名文件。 */
  public async read_workspace_document(path: unknown): Promise<AgentDocument> {
    this.assert_workspace_available();
    const chatId = this.chat_id;
    const document = await this.workspace.read_document(path);
    this.assert_chat_identity(chatId);
    return { chatId, ...document };
  }

  /** 配图与正文共用会话边界，旧会话的图片响应同样失效。 */
  public async read_workspace_image(
    href: string | null,
  ): Promise<{ bytes: Uint8Array; mime: string }> {
    this.assert_workspace_available();
    const chatId = this.chat_id;
    const image = await this.workspace.read_document_image(href);
    this.assert_chat_identity(chatId);
    return image;
  }

  /** 按需读取单个活跃或历史子代理的只读时间线与指标快照。 */
  public async read_subagent_snapshot(id: string | null): Promise<AgentSubagentSnapshot> {
    if (!id) throw new AppErrors.AppError("request.validation_failed");
    this.assert_available();
    const chatId = this.chat_id;
    const chat = this.chat;
    if (chat === null) throw new AppErrors.AppError("file.not_found");
    const snapshot = await chat.read_subagent_snapshot(
      chatId,
      id,
      this.subagent_speeds.get(id)?.snapshot ?? null,
    );
    this.assert_chat_identity(chatId);
    return structuredClone(snapshot);
  }

  /** 在公开读取入口校验序号，并从当前主分支或指定子代理会话解码历史图片。 */
  public async read_tool_image(
    entry_id: string | null,
    raw_index: string | null,
    subagent_id?: string | null,
  ): Promise<{ bytes: Uint8Array; mime: string }> {
    const index = Number(raw_index);
    if (!entry_id || !raw_index || !/^\d+$/.test(raw_index) || !Number.isSafeInteger(index)) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    this.assert_available();
    const chatId = this.chat_id;
    const chat = this.chat;
    const image =
      subagent_id && subagent_id !== ""
        ? await chat?.read_subagent_tool_image(subagent_id, entry_id, index)
        : chat?.view.read_tool_image(entry_id, index);
    this.assert_chat_identity(chatId);
    if (image === undefined) throw new AppErrors.AppError("file.not_found");
    return { bytes: Buffer.from(image.data, "base64"), mime: image.mimeType };
  }

  /** 上传不占用模型或脚本互斥，文件身份仍属于当前工程会话。 */
  public async upload_file(
    name: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<AgentFileAttachment> {
    this.assert_available();
    if (this.chat === null) {
      await this.ensure_chat();
      this.assert_available();
    }
    return this.workspace.uploads.upload(name, body, signal);
  }

  /** Gateway 关闭前取消请求体读取，让在途上传及时退出。 */
  public cancel_uploads(): void {
    this.workspace.cancel_uploads();
  }

  /** 文件下载遵守会话关闭屏障，存储层拥有定位与流的创建。 */
  public read_upload(id: string): ReturnType<AgentWorkspacePort["uploads"]["open"]> {
    this.assert_workspace_available();
    return this.workspace.uploads.open(id);
  }

  /** 附图等待可能直接抛出 AbortSignal 的取消原因，对外统一返回消息取消回执。 */
  private async prepare_message(
    message: AgentMessageInput,
    execution: AgentExecution,
  ): Promise<PreparedAgentMessage> {
    const { signal } = execution.controller;
    try {
      signal.throwIfAborted();
      const prepared = await prepare_agent_message(
        message,
        this.workspace.uploads,
        this.images,
        signal,
      );
      signal.throwIfAborted(); // 无附图或命中缓存时也可能在恢复执行前停止
      return prepared;
    } catch (cause) {
      if (cause !== signal.reason || !signal.aborted) throw cause;
      throw new AppErrors.AppError("runtime.cancelled", { cause });
    }
  }

  /** 菜单读取当前会话可用的轻量文件事实。 */
  public async list_files(): Promise<AgentFilesResponse> {
    this.assert_available();
    const chatId = this.chat_id;
    const files = await this.workspace.list_files();
    this.assert_chat_identity(chatId);
    return { chatId, files };
  }

  /** 队列内容由提交快照替换，即时发送资格也可能随运行状态独立变化。 */
  private get_queue_snapshot(): AgentChatFields["inputQueue"] {
    const source = this.chat?.state.queue;
    const canSendNow = this.can_send_now();
    if (this.queueSnapshot?.source !== source || this.queueSnapshot?.canSendNow !== canSendNow)
      this.queueSnapshot = {
        source,
        canSendNow,
        value: new AgentInputQueue(source).read_snapshot(canSendNow),
      };
    return this.queueSnapshot.value;
  }

  /** 重置结束后比较工程打开周期内的修订，已追平时省去复制和传输整段对话。 */
  public async read_snapshot(known_revision?: string): Promise<AgentChatSnapshot | null> {
    while (this.resetting !== null) await this.resetting;
    if (known_revision !== String(this.revision)) return this.get_snapshot();
    this.assert_not_disposed();
    return null;
  }

  /** 重置期间由已订阅的客户端等待新对话，工程列表仍可读取。 */
  public session_snapshot(): AgentChatSnapshot | undefined {
    return this.resetting === null ? this.get_snapshot() : undefined;
  }

  /** 快照由相同的提交事实投影，调用者只能取得独立值。 */
  public get_snapshot(): AgentChatSnapshot {
    this.assert_available();
    const { skills, subagents, ...fields } = this.read_fields();
    return structuredClone({
      ...fields,
      skills: [...skills],
      subagents: [...subagents],
      revision: this.revision,
      entries: this.chat?.entries ?? [],
    });
  }

  /** 运行在完成取消与收尾前仍占用工程。 */
  private get state(): AgentChatSnapshot["state"] {
    const execution = this.execution;
    if (execution === null || this.chat === null) return "idle";
    return execution.controller.signal.aborted ? "stopping" : "running";
  }
  /** 读取会话控制字段，用于事件比较和完整快照组装。 */
  private read_fields(): AgentChatFields {
    const chat = this.chat;
    return {
      chatId: this.chat_id,
      state: this.state,
      model: chat?.state.model ?? null,
      pendingQuestion: this.questions.read_pending(),
      skills: this.skills.get_reference_skills(),
      inputQueue: this.get_queue_snapshot(),
      doing: chat?.state.doing ?? null,
      context: chat?.context ?? EMPTY_AGENT_CONTEXT,
      usage: chat?.usage ?? EMPTY_AGENT_USAGE,
      tokenSpeed: this.main_speed.snapshot,
      runOutput: this.run_outputs,
      subagents: this.read_subagents(),
      completedRound: this.run === null ? this.completed_round : null,
    };
  }

  /** 为运行中子代理叠加脚本实时输出尾行；无动态覆盖时直接复用原数组引用。 */
  private read_subagents(): readonly AgentSubagentSummary[] {
    const chat = this.chat;
    if (chat === null || chat.subagents.length === 0) return EMPTY_AGENT_SUBAGENTS;
    let next: AgentSubagentSummary[] | null = null;
    for (let index = 0; index < chat.subagents.length; index++) {
      const item = chat.subagents[index]!;
      if (item.status !== "running") continue;
      const runningTool = chat.view.liveSubagents
        .get(Number(item.id) as ConversationId)
        ?.current_running_tool();
      if (runningTool === undefined || runningTool === null) continue;
      const line = this.run_outputs[runningTool.entryId]?.line;
      const activity = line ? `${runningTool.toolName} · ${line}` : runningTool.toolName;
      if (activity === item.activity) continue;
      next ??= [...chat.subagents];
      next[index] = { ...item, activity };
    }
    return next ?? chat.subagents;
  }

  /** 增删单条在途脚本尾行输出并保持映射引用不可变。 */
  private set_run_output(
    entry_id: string,
    tail: { stdout: string; stderr: string; line: string } | null,
  ): void {
    if (tail === null) {
      if (!Object.hasOwn(this.run_outputs, entry_id)) return;
      const next = { ...this.run_outputs };
      delete next[entry_id];
      this.run_outputs =
        Object.keys(next).length === 0 ? EMPTY_AGENT_RUN_OUTPUTS : Object.freeze(next);
      this.publish_snapshot();
      return;
    }
    const previous = this.run_outputs[entry_id];
    if (
      previous !== undefined &&
      previous.stdout === tail.stdout &&
      previous.stderr === tail.stderr &&
      previous.line === tail.line
    )
      return;
    this.run_outputs = Object.freeze({
      ...this.run_outputs,
      [entry_id]: Object.freeze({ entryId: entry_id, ...tail }),
    });
    this.publish_snapshot();
  }
  /** 已有对话独立持有主控模型与思考等级；运行中修改只影响下一轮，不改写全局默认。 */
  public select_model(request: JsonRecord): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat_id = request["chatId"] ?? this.chat_id;
      this.assert_chat_identity(chat_id);
      if (this.record === null) throw new AppErrors.AppError("request.validation_failed"); // 避免对空工程触发懒建会话记录
      const chat = await this.command_chat(chat_id);
      if (!this.has_conversation_history(chat))
        throw new AppErrors.AppError("request.validation_failed");
      const { binding, protocol } = resolve_agent_model_binding(
        request,
        this.settings.read_setting(),
        this.catalog.read(),
        this.options.providers,
        chat.state.model,
        this.options.acp,
      );
      if (isDeepStrictEqual(chat.state.model, binding)) return;
      await chat.change((state) => {
        state.model = binding;
      });
      // 空闲切离 ACP 时立即释放暖会话；运行中则由下一轮切换时释放。
      if (this.run === null) await this.close_unused_acp_session(protocol);
    });
  }

  /** 协调器同步清除提问并发布事件，回执指向浮层关闭后的修订。 */
  public resolve_question(request: JsonRecord): Promise<AgentCommandAck> {
    return this.with_ack(() => {
      this.assert_available();
      this.questions.resolve_question(request);
    });
  }

  /** 先恢复唯一登记和历史，再由工程注册表公布打开周期。 */
  public static async open(options: AgentServiceOptions): Promise<AgentService> {
    const service = new AgentService(options);
    try {
      const saved = await service.store.read();
      if (saved === null) service.begin_empty_chat();
      else await service.open_record(saved);
      return service;
    } catch (error) {
      try {
        await service.dispose();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Agent open and cleanup failed", {
          cause: error,
        });
      }
      throw error;
    }
  }

  /** 空对话先发布身份，首次上传或对话命令才认领本机目录。 */
  private begin_empty_chat(): void {
    this.pending_chat_id = random_id();
    this.publish_snapshot(true);
  }

  /** 首次写入排他占用快照身份，恢复旧工程时由工作区处理副本认领。 */
  private async open_record(saved: AgentChatRecord | null): Promise<void> {
    const { directories, protectedChatIds, projectPath } = this.options;
    const id =
      saved === null
        ? await directories.create(this.chat_id)
        : await directories.claim(saved.id, projectPath, protectedChatIds.has(saved.id));
    protectedChatIds.add(id);
    let record: AgentChatRecord;
    let created_storage: Storage | undefined;
    try {
      if (saved === null) {
        await directories.claim(id, projectPath, false);
        ({ record, storage: created_storage } = await this.store.create(id));
        this.pending_chat_id = null;
      } else {
        record = id === saved.id ? saved : await this.store.replace_id(saved, id);
      }
      this.record = record;
    } catch (error) {
      protectedChatIds.delete(id);
      if (id !== saved?.id) await directories.remove(id);
      throw error;
    }
    await this.activate_record(record, created_storage);
    // 历史工作区可能含数千个中间文件，后台串行回收以免阻塞发送与打开关键路径。
    directories.schedule_prune(protectedChatIds);
  }

  /** 上传登记和 SDK 历史分别绑定工作区身份与文档键。 */
  private async activate_record(
    { id, data }: AgentChatRecord,
    created_storage?: Storage,
  ): Promise<void> {
    await this.workspace.activate_chat(id, data.uploads, (file) =>
      this.store.save_upload(id, file),
    );
    this.chat = await this.create_chat(data.documentKey ?? id, created_storage);
    this.publish_snapshot(true);
  }

  /** chatId 只校验旧命令或预览的归属，工程路由始终使用 projectId。 */
  public assert_chat_identity(expected: unknown): void {
    this.assert_available();
    if (expected !== this.chat_id) throw new AppErrors.AppError("runtime.cancelled");
  }

  /** 旧对话与上传收尾之后才清理登记，重置租约保护整个交接过程。 */
  public reset(): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      this.assert_available();
      const lease = this.runtime_gate.begin_runtime("agent_reset");
      const resetting = this.reset_chat();
      this.resetting = resetting;
      try {
        await resetting;
        this.assert_not_disposed();
      } finally {
        this.resetting = null;
        this.runtime_gate.finish_runtime(lease);
      }
    });
  }

  /** 先等在途重接与命令结算，再清理持久化数据。 */
  private async reset_chat(): Promise<void> {
    await Promise.allSettled([this.recovering]);
    if (this.record === null) {
      this.begin_empty_chat();
      return;
    }
    await Promise.allSettled([...this.input_commands.values()].map(({ work }) => work));
    const old = this.record; // 清空登记之后仍需要旧身份来清理本机材料。
    this.chat?.log.reset("workspace");
    try {
      await this.close_chat("reset");
      await this.store.reset();
    } catch (error) {
      if (!this.disposed) {
        try {
          const saved = await this.store.read();
          // 数据库关闭失败也可能发生在清空已提交之后，按重新读到的事实交接。
          if (saved === null) await this.open_reset_chat(old);
          else await this.activate_record(saved);
        } catch (recovery) {
          throw new AggregateError([error, recovery], "Agent reset and recovery failed", {
            cause: error,
          });
        }
      }
      throw error;
    }
    await this.open_reset_chat(old);
  }

  /** 只有 SDK 历史已清空，才释放旧材料目录并创建空对话。 */
  private async open_reset_chat(old: AgentChatRecord): Promise<void> {
    try {
      await this.options.acp?.streams.close_session(old.id);
    } finally {
      this.record = null;
      this.runtime_gate.update_agent_round_started_at(undefined);
      this.options.protectedChatIds.delete(old.id);
      await this.options.directories.remove(old.id);
      if (!this.disposed) this.begin_empty_chat();
    }
  }

  /** 所有公开输入命令先按产品身份去重，再进入原有租约与队列规则。 */
  public async input_command(
    kind: AgentInputCommandKind,
    request: JsonRecord,
  ): Promise<AgentInputCommandAck> {
    const from_revision = this.revision;
    const chat = await this.command_chat(request["chatId"]);
    this.assert_available();
    const { chatId: _chatId, commandId, ...body } = request;
    if (
      typeof commandId !== "string" ||
      commandId.length === 0 ||
      commandId.length > AGENT_INPUT_COMMAND_ID_LIMIT
    )
      throw agent_queue_validation_error("agent_input_command_invalid");
    const saved = chat.state.commands[commandId];
    const accepted = saved?.status === "accepted" ? saved : undefined;
    const running = this.input_commands.get(commandId);
    const previous = accepted ?? running;
    if (
      previous !== undefined &&
      (previous.kind !== kind || !isDeepStrictEqual(previous.request, body))
    )
      throw agent_queue_validation_error("agent_input_command_conflict");
    if (running !== undefined) return running.work;
    if (accepted !== undefined)
      return Promise.resolve({ ...this.ack(from_revision), status: "accepted" });
    // 受理期间的并发重复请求共用 Promise，仅在最终提交事务原子落盘 `accepted`。
    const requestBody = structuredClone(body); // 受理过程和并发查重共用固定的参数副本
    const command: AgentInputCommandSpec = { id: commandId, kind, request: requestBody };
    const work = (async (): Promise<AgentInputCommandAck> => {
      await this.accept_input_command(chat, command);
      return { ...this.ack(from_revision), status: "accepted" };
    })();
    this.input_commands.set(commandId, { kind, request: requestBody, work });
    void work
      .finally(() => {
        this.input_commands.delete(commandId);
      })
      .catch(() => undefined); // 原始 Promise 将受理错误返回命令调用方。
    return work;
  }

  /** 重连只查询受理结果，不产生新的输入或模型请求。 */
  public async input_command_status(request: JsonRecord): Promise<AgentInputCommandAck> {
    this.assert_chat_identity(request["chatId"]);
    if (typeof request["commandId"] !== "string")
      throw agent_queue_validation_error("agent_input_command_invalid");
    const commandId = request["commandId"];
    if (this.record === null && this.recovering === null)
      return { ...this.ack(), status: "unknown" };
    const chat = await this.command_chat(request["chatId"]);
    const running = this.input_commands.has(commandId);
    await chat.flush();
    chat.assert_usable();
    this.assert_available();
    if (this.chat !== chat) throw agent_queue_validation_error("agent_input_command_invalid");
    const status =
      chat.state.commands[commandId]?.status === "accepted"
        ? "accepted"
        : running
          ? "pending"
          : "unknown";
    return { ...this.ack(), status };
  }

  /** 受理成功时由业务事务原子写入 `accepted`，失败不留脏状态并原样透传错误。 */
  private async accept_input_command(
    chat: AgentChat,
    command: AgentInputCommandSpec,
  ): Promise<void> {
    if (this.chat !== chat) throw new AppErrors.AppError("runtime.cancelled");
    chat.assert_usable();
    const request = { ...command.request, chatId: this.chat_id };
    switch (command.kind) {
      case "send":
        await this.send_message(request, command);
        break;
      case "queue_send":
        await this.send_queued_message(request, command);
        break;
      case "fork":
        await this.fork_round(request, command);
        break;
      case "revise":
        await this.revise_round(request, command);
        break;
      case "continue":
        await this.continue_chat(request, command);
        break;
    }
  }

  /** 运行中入队，空闲时占用租约并完成模型与图片预检。 */
  public send_message(
    request: JsonRecord,
    command?: AgentInputCommandSpec,
  ): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_queue_available();
      const message = this.read_message(request);
      const execution = this.execution;
      if (
        execution !== null &&
        execution.phase !== "preparing" &&
        execution.phase !== "settling" &&
        !execution.controller.signal.aborted
      ) {
        await chat.change_queue((queue) => queue.enqueue(message), command);
        return;
      }
      if (chat.queue.is_paused) throw agent_queue_validation_error("agent_continue_required");
      const run = this.begin_run(command);
      await this.accept(run, () => this.prepare_run(chat, run, message));
    });
  }
  /** 编辑只作用于尚未发送的队列项。 */
  public update_queued_message(request: JsonRecord): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_queue_available();
      const { id, message } = read_queue_message_request(request);
      await chat.change_queue((queue) => queue.update(id, message));
    });
  }
  /** 删除草稿经队列事务校验发送状态并同步暂停态。 */
  public delete_queued_message(request: JsonRecord): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_queue_available();
      await chat.change_queue((queue) => queue.delete(read_queue_id(request)));
    });
  }
  /** 重排校验完整身份排列，`sending` 项仍属于队列。 */
  public reorder_queued_messages(request: JsonRecord): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_queue_available();
      const ids = request["ids"];
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
        throw agent_queue_validation_error("agent_input_queue_invalid_order");
      await chat.change_queue((queue) => queue.reorder(ids as string[]));
    });
  }
  /** 运行中占用选中的草稿并请求停止，由当前调度循环接续。 */
  public send_queued_message(
    request: JsonRecord,
    command?: AgentInputCommandSpec,
  ): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_queue_available();
      const id = read_queue_id(request);
      const run = this.run;
      if (run === null) {
        const started = this.begin_run(command);
        await this.accept(started, async () => {
          const item = await chat.change_queue((queue) => queue.begin_send(id));
          return this.prepare_run(chat, started, item, { queuedId: id });
        });
        return;
      }
      if (!this.can_send_now()) throw new AppErrors.AppError("runtime.busy");
      const execution = run.execution;
      const interrupt: QueuedInterrupt = {
        command,
        accepted: Promise.withResolvers<void>(),
        reservation: chat
          .change_queue((queue) => queue.begin_send(id))
          .then(async (item) => {
            // 事务期间轮次可能自然结束或进入不可停止的工具。
            if (this.chat !== chat || execution.controller.signal.aborted)
              throw new AppErrors.AppError("runtime.cancelled");
            if (execution.phase === "settling") return item;
            if (!chat.can_stop || this.questions.has_pending) {
              await chat.change_queue((queue) => queue.cancel_send());
              throw new AppErrors.AppError("runtime.busy");
            }
            this.cancel_execution(chat, execution, "queue_send");
            return item;
          }),
      };
      run.interrupt = interrupt;
      try {
        await Promise.all([interrupt.reservation, interrupt.accepted.promise]);
      } finally {
        if (run.interrupt === interrupt) {
          run.interrupt = null;
          this.publish_snapshot();
        }
      }
    });
  }
  /** 继续优先发送队首，空队列才恢复原失败轮次。 */
  public continue_chat(
    request: JsonRecord,
    command?: AgentInputCommandSpec,
  ): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_queue_available();
      const round = chat.entries.findLast(
        (entry) => entry.kind === "user_message" && entry.delivery === "round",
      );
      const failed =
        round?.kind === "user_message" && round.delivery === "round" && round.status === "error";
      const message = read_agent_continue_message(request);
      const has_items = chat.queue.has_items;
      if (!has_items && !failed) throw agent_queue_validation_error("agent_continue_unavailable");
      if (message !== null && !has_items)
        throw agent_queue_validation_error("agent_continue_message_without_queue");
      const run = this.begin_run(command);
      const execution = run.execution;
      await this.accept(run, async () => {
        if (has_items) {
          const next = await chat.change_queue((queue) => queue.begin_next(true));
          if (next === null) throw agent_queue_validation_error("agent_continue_unavailable");
          return this.prepare_run(chat, run, next, {
            queuedId: next.id,
            change: (state) => {
              const queue = new AgentInputQueue(state.queue);
              if (message !== null) queue.enqueue(message);
              queue.resume();
            },
          });
        } else if (failed) {
          const resolved = this.prepare_model(chat);
          execution.roundId = round.id;
          execution.phase = "running";
          this.main_speed.snapshot =
            round.averageTokensPerSecond === null
              ? null
              : {
                  roundId: round.id,
                  tokensPerSecond: Number(
                    round.averageTokensPerSecond.toFixed(AGENT_TOKEN_SPEED_DECIMAL_PLACES),
                  ),
                };
          const accepted = await chat.continue_round(
            execution,
            (state) => {
              resolved.bind(state);
              const previous = state.rounds[round.id]!;
              previous.status = "running";
              previous.endedAt = null;
              previous.averageTokensPerSecond = null;
            },
            { model: resolved.model, thinkingLevel: resolved.thinkingLevel },
          );
          await this.close_unused_acp_session(resolved.model.api);
          chat.log.begin_run(round.id, "continue");
          return () => this.drive(chat, run, accepted);
        }
      });
    });
  }
  /** 完整轮次分叉共用输入命令幂等与运行租约。 */
  public fork_round(
    request: JsonRecord,
    command?: AgentInputCommandSpec,
  ): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_available();
      if (this.execution !== null) throw new AppErrors.AppError("runtime.busy");
      const roundId = request["roundId"];
      if (typeof roundId !== "string")
        throw agent_queue_validation_error("agent_revision_unavailable");
      const run = this.begin_run(command);
      await this.accept(run, () => chat.fork_round(roundId, command));
    });
  }

  /** 用户输入按轮次修订，助手回复仅限最新轮次末条。预检完成后才创建分支。 */
  public async revise_round(
    request: JsonRecord,
    command?: AgentInputCommandSpec,
  ): Promise<AgentCommandAck> {
    // 直接调用与 HTTP 入口共用命令登记、幂等去重和恢复事实。
    if (command === undefined) {
      await this.command_chat(request["chatId"] ?? this.chat_id);
      return this.input_command("revise", {
        ...request,
        chatId: request["chatId"] ?? this.chat_id,
        commandId: randomUUID(),
      });
    }
    return this.with_ack(async () => {
      const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
      this.assert_available();
      if (this.execution !== null) throw new AppErrors.AppError("runtime.busy");
      const revision = normalize_agent_revision_request(request);
      if (revision === null) throw agent_queue_validation_error("agent_revision_unavailable");
      const entries = chat.entries;
      const index = entries.findIndex((entry) => entry.id === revision.entryId);
      const target = entries[index];
      // 日志记录目标所属轮次，历史修订不能误记为最新轮次。
      const round = entries.findLast(
        (entry, position) =>
          position <= index && entry.kind === "user_message" && entry.delivery === "round",
      );
      const valid =
        target?.kind === "user_message"
          ? target.delivery === "round" && target.status !== "running"
          : target?.kind === "assistant_message" &&
            target.status !== "running" &&
            !entries.some(
              (entry, position) =>
                position > index &&
                (entry.kind === "assistant_message" ||
                  (entry.kind === "user_message" && entry.delivery === "round")),
            );
      if (!valid || target === undefined || round === undefined)
        throw agent_queue_validation_error("agent_revision_unavailable");
      const run = this.begin_run(command);
      const execution = run.execution;
      await this.accept(run, async () => {
        if (target.kind === "assistant_message") {
          chat.log.revise(round.id, "assistant", revision.message.text);
          await chat.revise_assistant(target, revision.message.text, command);
          return;
        }
        const resolved = this.prepare_model(chat);
        const prepared = await this.prepare_message(revision.message, execution);
        this.assert_execution(execution);
        chat.log.revise(round.id, "user", revision.message.text);
        const conversation = await chat.fork_user_revision(
          target,
          resolved.model,
          resolved.thinkingLevel,
        );
        const accepted = await this.submit_round(chat, execution, revision.message, prepared, {
          conversation,
          change: resolved.bind,
        });
        await this.close_unused_acp_session(resolved.model.api);
        return () => this.drive(chat, run, accepted);
      });
    });
  }
  /** 手动压缩返回受理回执，摘要结算由后台持有租约。 */
  public compact_context(): Promise<AgentCommandAck> {
    return this.with_ack(async () => {
      const chat = await this.command_chat(this.chat_id);
      this.assert_queue_available();
      if (this.execution !== null) throw new AppErrors.AppError("runtime.busy");
      if (!chat.context.compactable)
        throw agent_queue_validation_error("agent_context_not_compactable");
      const run = this.begin_run();
      const execution = run.execution;
      await this.accept(run, async () => {
        const { bind, binding } = await this.update_model(chat);
        this.assert_execution(execution);
        // 升级前的老工程或已删模型回退后执行手动压缩时，顺手固化当前模型绑定。
        if (!isDeepStrictEqual(chat.state.model, binding)) await chat.change(bind);
        return async () => {
          try {
            execution.phase = "compacting";
            const result = await chat.compact("manual", execution);
            if (result.status === "error") throw result.error;
            if (result.status === "running") throw new Error("Compaction summary did not settle");
          } catch (error) {
            if (
              !(error instanceof AgentCompactionError) &&
              !is_agent_cancellation(error, execution.controller.signal)
            )
              chat.log.report_failure("compaction", error);
          }
        };
      });
    });
  }
  /** 工程提交保持原子边界，其余执行公开停止请求并等待 SDK 结算。 */
  public stop(): Promise<AgentCommandAck> {
    return this.with_ack(() => {
      this.assert_available();
      const chat = this.chat;
      const execution = this.execution;
      if (chat?.can_stop === false) throw new AppErrors.AppError("runtime.busy");
      if (execution === null || execution.cancellation !== undefined) return;
      this.cancel_execution(chat, execution, "user");
    });
  }
  /** 单次任务固定本次运行的结算句柄，避免快速结束后从界面时间线猜测结果。 */
  public async run_unattended(text: string, signal: AbortSignal): Promise<AgentRunSummary> {
    const message = this.read_message({ text });
    const chat = await this.command_chat(this.chat_id);
    signal.throwIfAborted(); // 会话首次激活期间也可能收到退出信号。
    const run = this.begin_run();
    // 进程退出沿用关闭路径，已进入工作区提交的写入仍由事务完成收尾。
    const stop = () => this.cancel_execution(chat, run.execution, "shutdown");
    signal.addEventListener("abort", stop, { once: true });
    try {
      await this.accept(run, () => this.prepare_run(chat, run, message));
      await run.settlement;
      if (!run.outcome) throw new AppErrors.AppError("runtime.internal_invariant");
      return { ...run.outcome, usage: { ...chat.usage } };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  /** 关闭会话后按未命名工程的去向处理工作区。 */
  public async dispose(discard_workspace = false): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe_skills();
    this.cancel_uploads();
    try {
      // 在途重置和重接各自由原请求报告失败，关闭仍须完成资源清理。
      await Promise.allSettled([this.resetting, this.recovering]);
      if (this.record !== null) await this.close_chat("shutdown");
    } finally {
      const chat_id = this.record?.id;
      if (chat_id !== undefined) this.options.protectedChatIds.delete(chat_id);
      try {
        try {
          if (chat_id !== undefined) await this.options.acp?.streams.close_session(chat_id);
        } finally {
          await this.store.close();
        }
      } finally {
        if (discard_workspace && chat_id !== undefined)
          await this.options.directories.remove(chat_id);
      }
    }
  }

  /** 一次运行持有工程租约，队列接续只替换轮次执行身份。 */
  private begin_run(command?: AgentInputCommandSpec): AgentRun {
    if (this.run !== null) throw new AppErrors.AppError("runtime.busy");
    const chat = this.require_chat();
    chat.assert_usable();
    const lease = this.runtime_gate.begin_runtime("agent");
    const run = {
      execution: chat.begin_execution(lease, command),
      settlement: null,
      interrupt: null,
    };
    this.run = run;
    return run;
  }
  /** 命令在受理后返回，运行结算覆盖预检、后台执行和清理。 */
  private async accept(run: AgentRun, prepare: () => Promise<AgentWork | void>): Promise<void> {
    const chat = this.require_chat();
    const execution = run.execution;
    const acceptance = prepare();
    execution.acceptance = acceptance;
    // 关闭入口从预检起就等待同一次结算，避免与预检失败同时清理会话。
    const settlement = acceptance.then(
      (work) => {
        execution.acceptance = null;
        return work === undefined ? this.finish_run(chat, run, []) : this.run_work(chat, run, work);
      },
      () => {
        execution.acceptance = null;
        return this.finish_run(chat, run, [], true);
      },
    );
    run.settlement = settlement;
    void settlement.catch(() => undefined); // 命令或后台运行负责报告对应阶段的故障。

    let work: AgentWork | void;
    try {
      work = await acceptance;
    } catch (error) {
      try {
        await settlement;
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Agent input preparation and cleanup failed", {
          cause: error,
        });
      }
      throw error;
    }
    if (work === undefined) await settlement;
    await chat.flush();
    chat.assert_usable();
  }
  /** 后台执行与取消共用收尾，清理故障由拥有者记录。 */
  private async run_work(chat: AgentChat, run: AgentRun, work: AgentWork): Promise<void> {
    this.completed_round = null; // 预检失败时保留上一轮结果。
    const errors: unknown[] = [];
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.finish_run(chat, run, errors);
    } catch (error) {
      const cancellation = await run.execution.cancellation?.catch((cause: unknown) => cause);
      if (cancellation !== error) {
        chat.log.report_failure("cleanup", error);
        chat.log.flush();
      }
      throw error;
    }
  }
  /** 受理和后台执行共用退出边界，清理错误附加到首个故障，副作用退出后才释放租约。 */
  private async finish_run(
    chat: AgentChat,
    run: AgentRun,
    errors: unknown[],
    pause = errors.length > 0,
  ): Promise<void> {
    const execution = run.execution;
    try {
      await run.interrupt?.reservation.catch(() => undefined); // 等待占用事务退出，避免迟到提交。
      await execution.cancellation?.catch((error) => errors.push(error));
      try {
        if (!chat.sealed) {
          if (execution.controller.signal.aborted || pause) await this.pause_queue(chat);
          else await chat.flush();
        }
      } catch (error) {
        errors.push(error);
      }
      if (chat.sealed) await chat.close().catch((error) => errors.push(error));
    } finally {
      run.interrupt?.accepted.reject(errors[0] ?? new AppErrors.AppError("runtime.cancelled"));
      this.release(run);
    }
    const failures = [...new Set(errors)];
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Agent execution and cleanup failed", {
        cause: failures[0],
      });
  }

  /** 首条输入受理后返回调度循环，由运行拥有者负责启动。 */
  private async prepare_run(
    chat: AgentChat,
    run: AgentRun,
    message: AgentMessageInput,
    options?: AgentSubmitOptions,
  ): Promise<AgentWork> {
    const accepted = await this.prepare_round(chat, run.execution, message, options);
    return () => this.drive(chat, run, accepted);
  }

  /** 显式发送与队列接续共用图片、模型准备和单事务 SDK 受理。 */
  private async prepare_round(
    chat: AgentChat,
    execution: AgentExecution,
    message: AgentMessageInput,
    options?: AgentSubmitOptions,
  ): ReturnType<AgentChat["submit"]> {
    await this.skills.refresh();
    const prepared = await this.prepare_message(message, execution);
    this.assert_execution(execution);
    const resolved = this.prepare_model(chat);
    const caller_change = options?.change;
    const submission = await this.submit_round(chat, execution, message, prepared, {
      ...options,
      agent: { model: resolved.model, thinkingLevel: resolved.thinkingLevel },
      change: (state) => {
        resolved.bind(state);
        caller_change?.(state);
      },
    });
    await this.close_unused_acp_session(resolved.model.api);
    return submission;
  }

  /** 显式发送、修订与队列接续共用新轮次入口，受理成功后更新工程活跃时间。 */
  private async submit_round(
    chat: AgentChat,
    execution: AgentExecution,
    message: AgentMessageInput,
    prepared: PreparedAgentMessage,
    options: AgentSubmitOptions = {},
  ): ReturnType<AgentChat["submit"]> {
    execution.phase = "running";
    this.main_speed.tracker.reset();
    this.main_speed.updated_at = null;
    this.main_speed.snapshot = null;
    const submission = await chat.submit(message, prepared, execution, "round", options);
    this.runtime_gate.update_agent_round_started_at(performance.now());
    return submission;
  }
  /** 结算当前轮次后才安排下一轮，连续失败只自动接续一次。 */
  private async drive(
    chat: AgentChat,
    run: AgentRun,
    initial: Awaited<ReturnType<AgentChat["submit"]>>,
  ): Promise<void> {
    const chat_id = this.chat_id; // 关闭或重置可能清空当前登记，收尾仍按原对话释放。
    let accepted = initial;
    let following_failure = false;
    for (;;) {
      const execution = run.execution;
      let status: AgentLogStatus = "success";
      let failure: unknown;
      try {
        await chat.run(accepted, execution);
        if (execution.controller.signal.aborted) status = "stopped";
      } catch (error) {
        status = is_agent_cancellation(error, execution.controller.signal) ? "stopped" : "error";
        if (status === "error") failure = error;
      }
      run.outcome = { status, error: failure };
      chat.log.finish_run(status, {
        ...(status === "stopped" && execution.stop_reason !== null
          ? { stop_reason: execution.stop_reason }
          : {}),
        ...(failure instanceof AgentCompactionError
          ? { failure: { operation: "compaction" as const, task_id: failure.task_id } }
          : failure === undefined
            ? {}
            : { error: failure }),
      });
      // 失败或停止后，即便会话已封闭也要释放等待回填的 MCP 请求，防止下一轮接管。
      if (status !== "success") await this.options.acp?.streams.close_session(chat_id, true);
      if (chat.sealed) return;
      await chat.finish_round(
        execution,
        status,
        this.main_speed.tracker.finish_round(performance.now()),
      );
      this.main_speed.snapshot = null;

      const interrupt = run.interrupt;
      const selected = interrupt === null ? null : await interrupt.reservation.catch(() => null);
      await execution.cancellation;
      if (this.chat !== chat) return;
      if (selected === null && status === "error" && following_failure) {
        await this.pause_queue(chat);
        return;
      }
      const next =
        selected ??
        (!execution.controller.signal.aborted && chat.queue.has_items && !chat.queue.is_paused
          ? await chat.change_queue((queue) => queue.begin_next())
          : null);
      if (
        this.chat !== chat ||
        (execution.controller.signal.aborted && execution.stop_reason !== "queue_send")
      )
        return;
      // 自动接续队列时不产生中间提醒，只考虑本次运行的最后一轮。
      if (next === null) {
        if (status === "success" && execution.roundId !== null) {
          this.completed_round = { roundId: execution.roundId, exported: execution.filesExported };
        }
        return;
      }

      const following = chat.begin_execution(
        execution.lease,
        selected === null ? undefined : interrupt?.command,
      );
      run.execution = following;
      this.publish_snapshot();
      const acceptance = this.prepare_round(chat, following, next, { queuedId: next.id });
      following.acceptance = acceptance;
      try {
        accepted = await acceptance;
        if (selected !== null) {
          run.interrupt = null;
          interrupt?.accepted.resolve();
        }
      } catch (error) {
        if (is_agent_cancellation(error, following.controller.signal)) return;
        if (!chat.sealed) await this.pause_queue(chat);
        if (selected !== null) interrupt?.accepted.reject(error);
        else chat.log.report_failure("input_prepare", error);
        return;
      } finally {
        following.acceptance = null;
      }
      this.publish_snapshot();
      following_failure = selected === null && status === "error";
    }
  }

  /** 一次提交归还占用并暂停队列，保证重连读取同一份清理结果。 */
  private pause_queue(chat: AgentChat): Promise<void> {
    return chat.change_queue((queue) => {
      queue.cancel_send();
      queue.pause();
    });
  }
  /** 采用最新模型配置并释放未使用的 ACP 会话，失败保留原有历史。 */
  private async update_model(chat: AgentChat): Promise<ReturnType<AgentService["prepare_model"]>> {
    const resolved = this.prepare_model(chat);
    await chat.configure(resolved.model, resolved.thinkingLevel);
    await this.close_unused_acp_session(resolved.model.api);
    return resolved;
  }

  /** 采用其他协议后，释放该对话占用的 ACP 进程。 */
  private close_unused_acp_session(api: string): Promise<void> | undefined {
    if (api !== "antigravity-acp") return this.options.acp?.streams.close_session(this.chat_id);
  }

  /** 预检只固定请求配置，调用者选择在提交事务中固化首次绑定或失效回退结果。 */
  private prepare_model(chat: AgentChat) {
    const previous = chat.state.model; // 记录预检时的旧绑定，防止事务覆盖并发期间用户新切换的选择
    const resolved = register_agent_model(
      chat.models,
      this.settings.read_setting(),
      { user_agent: this.user_agent },
      this.catalog,
      this.options.providers,
      this.auth,
      this.options.acp
        ? {
            service: this.options.acp,
            chat_id: this.chat_id,
            read_history_boundary: chat.read_history_boundary,
          }
        : undefined,
      previous,
    );
    this.model_config = resolved.model_config;
    const binding: AgentChatModelBinding = {
      id: resolved.model_config.id,
      thinkingLevel: resolved.model_config.thinking.level,
    }; // 由生效配置派生出的最终对话绑定
    // 仅在绑定未被并发改写且确实变化（首次固化、模型删除回退或能力表裁剪）时写回状态。
    const bind = (state: { model: AgentChatModelBinding | null }): void => {
      if (isDeepStrictEqual(state.model, previous) && !isDeepStrictEqual(state.model, binding)) {
        state.model = binding;
      }
    };
    return { ...resolved, binding, bind };
  }

  /** 区分空对话（含仅上传文件尚未发言）与已产生实际对话记录的会话。 */
  private has_conversation_history(chat: AgentChat): boolean {
    return chat.state.model !== null || Object.keys(chat.state.rounds).length > 0;
  }
  /** 会话创建时绑定宿主能力，动态提示在真实请求准备完成后读取。 */
  private async create_chat(documentKey: string, created_storage?: Storage): Promise<AgentChat> {
    const resources = this.resources;
    const models = createModels();
    const chat_id = this.chat_id; // 工具和运行日志固定使用创建时的对话身份。
    const log = new AgentRuntimeLog(this.log_manager.scope({ chat_id }), chat_id);
    const chat = await AgentChat.open({
      documentKey,
      storage: created_storage ?? (await this.store.open_storage()),
      isNew: created_storage !== undefined,
      readBatch: (read) => this.store.read_batch(read),
      cwd: this.workspace.root_path,
      models,
      commonTools: [create_agent_read_skill_tool(() => this.skills.get_current())],
      tools: this.create_tools(chat_id),
      subagentTools: [this.create_subagent_workspace_run_tool()],
      continueText: () => this.read_continue_text(),
      systemPrompt: () => {
        const override = this.settings.read_setting().agent_personality;
        return insert_agent_personality(
          resources.baseSystemPrompt,
          typeof override === "string" ? override : resources.defaultPersonality,
        );
      },
      subagentPrompt: () => resources.subagentPrompt,
      unattended: this.options.unattended,
      workspacePrompt: AGENT_WORKSPACE_CONTRACT_PROMPT,
      searchPrompt: () =>
        format_search_prompt(resolve_agent_search_model(this.settings.read_setting()) !== null),
      skillsPrompt: () => format_agent_skills_for_system_prompt(this.skills.get_current()),
      log,
      images: this.images,
      onChange: () => this.publish_snapshot(),
      onModelEvent: (event, subagentId) => this.observe_model(event, subagentId),
      onCloseProviderSession: async (sessionId) => {
        await this.options.acp?.streams.close_provider_session(sessionId);
      },
      onClosing: (closing) => {
        if (this.chat === closing) this.questions.reset();
      },
    });
    return chat;
  }

  /** 子代理受限版脚本工具：限定写入专属目录，屏蔽 `doing` 与 `generateFiles`，跳过技能刷新。 */
  private create_subagent_workspace_run_tool() {
    return create_agent_workspace_run_tool({
      restricted: true,
      run: async ({ script, timeoutMs, callId, conversationId }, signal) => {
        const execution = this.require_execution();
        const chat = this.require_chat();
        const subagent = chat.read_running_subagent(conversationId, callId);
        if (subagent === null) throw new AppErrors.AppError("runtime.internal_invariant");
        const entry_id = subagent.entryId;
        const search = create_search_port(this.settings.read_setting());
        try {
          return await this.workspace.run(
            {
              script,
              timeoutMs,
              subagent: { workDir: subagent.workDir },
              ...(search === undefined ? {} : { search }),
              ...(entry_id === undefined
                ? {}
                : {
                    output: (tail) => {
                      if (
                        this.execution !== execution ||
                        execution.controller.signal.aborted ||
                        signal.aborted
                      )
                        return;
                      this.set_run_output(entry_id, tail);
                    },
                  }),
            },
            signal,
          );
        } finally {
          if (entry_id !== undefined) this.set_run_output(entry_id, null);
        }
      },
    });
  }
  /** 产品工具复用后端服务与当前租约，统一经过错误和参数边界。 */
  private create_tools(chat_id: string) {
    return [
      create_agent_batch_llm_request_tool(async (input, signal) => {
        const execution = this.require_execution();
        if (execution.batchStopped)
          throw new AgentToolError({ code: "batch_task.stopped", stop_source: "user" });
        this.runtime_gate.assert_agent_runtime(execution.lease);
        signal.throwIfAborted();
        const config_snapshot = structuredClone(this.settings.read_setting());
        const model = resolve_agent_batch_model(
          config_snapshot,
          this.model_config!,
          input.model_usage,
          this.catalog.read(),
          input.thinking_downgrade === true,
          this.options.providers,
          this.options.acp,
          { fallback_dedicated_translation: true }, // 通用批量请求命中专用纯文本译模时自动回退主控。
        );
        try {
          const result = await this.batch_requests.run(
            execution.lease,
            signal,
            this.workspace.root_path,
            { model, config_snapshot },
            input.request_file,
            chat_id,
          );
          if (this.execution === execution && result.stop_source === "user")
            execution.batchStopped = true;
          return result;
        } catch (error) {
          if (
            error instanceof BatchRequestCompletionError &&
            this.execution === execution &&
            error.summary.stop_source === "user"
          )
            execution.batchStopped = true;
          throw error;
        }
      }),
      create_agent_batch_item_translation_tool(async (input, thinking_downgrade, signal) => {
        const execution = this.require_execution();
        // 用户停止后本轮不再启动翻译，明确拒绝以免把上次运行的事实当作本次结果。
        if (execution.batchStopped)
          throw new AgentToolError({ code: "batch_translation.stopped", stop_source: "user" });
        signal.throwIfAborted();
        this.runtime_gate.assert_agent_runtime(execution.lease);
        let selection: BatchTranslationSelection;
        if (input.targets_file !== undefined) {
          const targets = await this.workspace.read_translation_targets(input.targets_file, signal);
          // 产品停止先于 SDK 工具取消生效，清单读取期间任一方取消都不能启动批译。
          this.assert_execution(execution);
          signal.throwIfAborted();
          selection = {
            targets,
            ...(input.item_statuses === undefined ? {} : { item_statuses: input.item_statuses }),
          };
        } else {
          selection = { item_statuses: input.item_statuses };
        }
        const model = resolve_agent_batch_model(
          this.settings.read_setting(),
          this.model_config!,
          "batch_translation",
          this.catalog.read(),
          thinking_downgrade,
          this.options.providers,
          this.options.acp,
        );
        try {
          const result = await this.batch_translation.run_under_agent(
            execution.lease,
            signal,
            model,
            selection,
            chat_id,
          );
          if (this.execution === execution && result.stop_source === "user")
            execution.batchStopped = true;
          return result;
        } catch (error) {
          if (
            error instanceof BatchTaskCompletionError &&
            this.execution === execution &&
            error.result.stop_source === "user"
          )
            execution.batchStopped = true;
          throw error;
        }
      }),
      create_agent_ask_user_tool(this.questions),
      create_agent_workspace_run_tool({
        run: async ({ script, timeoutMs, callId }, signal) => {
          const execution = this.require_execution();
          const entry_id = this.require_chat().view.tool_entry_id(callId)!; // 工具入口已等待投影完成
          const search = create_search_port(this.settings.read_setting());
          try {
            return await this.workspace.run(
              {
                script,
                timeoutMs,
                ...(search === undefined ? {} : { search }),
                doing: async (text) => {
                  signal.throwIfAborted();
                  this.assert_execution(execution);
                  await this.require_chat().change((state) => {
                    signal.throwIfAborted();
                    this.assert_execution(execution);
                    state.doing = text;
                  });
                },
                output: (tail) => {
                  if (
                    this.execution !== execution ||
                    execution.controller.signal.aborted ||
                    signal.aborted
                  )
                    return;
                  this.set_run_output(entry_id, tail);
                },
                onFilesGenerated: () => {
                  execution.filesExported = true;
                },
              },
              signal,
            );
          } finally {
            this.set_run_output(entry_id, null);
          }
        },
        refresh_skills: () => this.skills.refresh(),
      }),
      create_agent_workspace_apply_tool(this.workspace),
      create_agent_subagent_tool((prompts, api, signal) =>
        this.run_subagent_batch(prompts, api, signal),
      ),
    ];
  }

  /** 在单次 `subagent` 调用内并发派发 1–4 只子代理，隔离单只非取消故障并在取消时待全批收尾。 */
  private async run_subagent_batch(
    prompts: readonly string[],
    api: ToolExecutionApi,
    signal: AbortSignal,
  ): Promise<AgentSubagentToolResult[]> {
    const execution = this.require_execution();
    this.runtime_gate.assert_agent_runtime(execution.lease);
    const personas = pick_subagent_personas(prompts.length); // 同批不重样角色分配
    // 遵循执行内配置固定：整批固化当前轮次实际生效的模型绑定，不受运行中切模影响。
    const active_model: AgentChatModelBinding | null =
      this.model_config === null
        ? null
        : {
            id: this.model_config.id,
            thinkingLevel: this.model_config.thinking.level,
          };
    const settled = await Promise.allSettled(
      prompts.map(async (prompt, batchIndex): Promise<AgentSubagentToolResult> => {
        const persona = personas[batchIndex]!;
        const workDir = `${AGENT_WORKSPACE_SUBAGENTS_ROOT}/${persona}-${random_id().slice(0, 8)}`;
        try {
          const workDirAbs = await this.workspace.ensure_subagent_directory(workDir);
          // 目录创建为异步边界，真正启动子会话前再次核对运行身份与取消信号。
          this.assert_execution(execution);
          signal.throwIfAborted();
          return await this.require_chat().run_subagent({
            prompt,
            batchIndex,
            api,
            persona,
            workDir,
            workDirAbs,
            signal,
            model: active_model,
            finishSpeed: (subagentId) => this.finish_subagent_speed(subagentId),
          });
        } catch (error) {
          if (
            is_agent_cancellation(error, signal) ||
            is_agent_cancellation(error, execution.controller.signal)
          ) {
            throw error;
          }
          // 单只非取消异常收敛为该项失败回执，避免提前打断同批其他运行中的子代理。
          return {
            status: "failed",
            agent: persona,
            work_dir: workDir,
            result: "",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    // 取消时等待全批子会话完成终态落盘与进程回收后再统一上抛取消信号。
    signal.throwIfAborted();
    const results: AgentSubagentToolResult[] = [];
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") results.push(outcome.value);
      else throw outcome.reason;
    }
    return results;
  }
  /** 每个可见增量参与对应会话的测速统计，主控与并发子代理共用同一套采样与发布节奏。 */
  private observe_model(event: AssistantMessageEvent, subagent_id: string | null): void {
    const execution = this.execution;
    if (execution === null || execution.controller.signal.aborted) return;
    if (subagent_id === null) {
      if (execution.roundId === null) return;
      this.observe_speed_slot(this.main_speed, execution.roundId, event);
      return;
    }
    let slot = this.subagent_speeds.get(subagent_id);
    if (slot === undefined) {
      slot = { tracker: new AgentTokenSpeed(), updated_at: null, snapshot: null };
      this.subagent_speeds.set(subagent_id, slot);
    }
    this.observe_speed_slot(slot, subagent_round_entry_id(subagent_id), event);
  }

  /** 将流式模型事件馈入单个测速槽，按时间窗口合并发布实时速率。 */
  private observe_speed_slot(
    slot: SpeedTrackerSlot,
    round_id: string,
    event: AssistantMessageEvent,
  ): void {
    if (
      event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "toolcall_delta"
    ) {
      const content = event.partial.content[event.contentIndex];
      const now = performance.now();
      if (!(content?.type === "thinking" && content.redacted))
        slot.tracker.record(event.delta, now);
      if (
        slot.updated_at === null ||
        now - slot.updated_at >= AGENT_TOKEN_SPEED_PUBLISH_INTERVAL_MS
      ) {
        slot.updated_at = now;
        const speed = slot.tracker.measure(now);
        if (speed !== null) {
          slot.snapshot = {
            roundId: round_id,
            tokensPerSecond: Number(speed.toFixed(AGENT_TOKEN_SPEED_DECIMAL_PLACES)),
          };
        }
        this.publish_snapshot();
      }
    } else if (event.type === "done" || event.type === "error") {
      const message = event.type === "done" ? event.message : event.error;
      slot.tracker.finish_response(performance.now(), message.usage.output);
      slot.updated_at = null;
    }
  }

  /** 结算单只子代理的最终平均生成速度并回收其运行态测速槽。 */
  private finish_subagent_speed(subagent_id: string): number | null {
    const slot = this.subagent_speeds.get(subagent_id);
    if (slot === undefined) return null;
    const average = slot.tracker.finish_round(performance.now());
    this.subagent_speeds.delete(subagent_id);
    return average;
  }

  /** 投影直接提供条目变化。这里只比较会话控制字段与活跃子代理指标。 */
  private publish_snapshot(force = false): void {
    if (this.disposed || (this.chat === null && this.pending_chat_id === null)) return;
    const fields = this.read_fields();
    const previous = this.publishedFields;
    const timeline = this.chat?.view.take_change();
    const subagent_deltas = this.chat?.view.take_subagent_changes() ?? [];
    if (force || previous === null || previous.chatId !== fields.chatId || timeline?.replace) {
      this.published_subagent_metrics.clear();
      this.revision++;
      const event: AgentChatEvent = {
        type: "snapshot_seed",
        revision: this.revision,
        snapshot: {
          ...fields,
          skills: [...fields.skills],
          subagents: [...fields.subagents],
          revision: this.revision,
          entries: this.chat?.entries ?? [],
        },
      };
      this.publish_event(event);
    } else {
      const changes: AgentChatChange[] = [];
      if (!isDeepStrictEqual(fields.tokenSpeed, previous.tokenSpeed))
        changes.push({ type: "token_speed", tokenSpeed: fields.tokenSpeed });
      if (!isDeepStrictEqual(fields.runOutput, previous.runOutput))
        changes.push({ type: "run_output", runOutput: fields.runOutput });
      if (!isDeepStrictEqual(fields.subagents, previous.subagents))
        changes.push({ type: "subagents", subagents: [...fields.subagents] });
      for (const delta of subagent_deltas) {
        if (delta.replace) {
          changes.push({
            type: "subagent_entries_replace",
            subagentId: delta.subagentId,
            entries: delta.entries,
          });
        } else {
          for (const entry of delta.entries) {
            changes.push({
              type: "subagent_entry_upsert",
              subagentId: delta.subagentId,
              entry,
            });
          }
        }
      }
      const chat = this.chat;
      if (chat !== null && chat.view.liveSubagents.size > 0) {
        const live_ids = new Set<string>();
        for (const subView of chat.view.liveSubagents.values()) {
          live_ids.add(subView.id);
          const metrics: AgentSubagentMetrics = {
            context: subView.context,
            usage: chat.view.read_conversation_usage(subView.conversationId),
            tokenSpeed: this.subagent_speeds.get(subView.id)?.snapshot ?? null,
          };
          if (!isDeepStrictEqual(metrics, this.published_subagent_metrics.get(subView.id))) {
            // `context / usage / tokenSpeed` 均为不可变值快照，无需深拷贝即可安全缓存与广播。
            this.published_subagent_metrics.set(subView.id, metrics);
            changes.push({
              type: "subagent_metrics",
              subagentId: subView.id,
              metrics,
            });
          }
        }
        for (const id of this.published_subagent_metrics.keys()) {
          if (!live_ids.has(id)) this.published_subagent_metrics.delete(id);
        }
      } else {
        this.published_subagent_metrics.clear();
      }
      if (fields.completedRound !== previous.completedRound)
        changes.push({ type: "completed_round", completedRound: fields.completedRound });
      for (const entry of timeline?.entries ?? []) changes.push({ type: "entry_upsert", entry });
      if (fields.state !== previous.state)
        changes.push({ type: "chat_status", state: fields.state });
      if (!isDeepStrictEqual(fields.model, previous.model))
        changes.push({ type: "model", model: fields.model });
      if (!isDeepStrictEqual(fields.pendingQuestion, previous.pendingQuestion))
        changes.push({ type: "pending_question", pendingQuestion: fields.pendingQuestion });
      if (!isDeepStrictEqual(fields.inputQueue, previous.inputQueue))
        changes.push({ type: "input_queue", inputQueue: fields.inputQueue });
      if (fields.doing !== previous.doing) changes.push({ type: "doing", doing: fields.doing });
      if (!isDeepStrictEqual(fields.context, previous.context))
        changes.push({ type: "context", context: fields.context });
      if (!isDeepStrictEqual(fields.usage, previous.usage))
        changes.push({ type: "usage", usage: fields.usage });
      if (fields.skills !== previous.skills)
        changes.push({ type: "skills_changed", skills: [...fields.skills] });
      if (changes.length > 0) {
        this.revision++;
        const event: AgentChatEvent = {
          type: "chat_update",
          revision: this.revision,
          changes,
        };
        this.publish_event(event);
      }
    }
    this.publishedFields = fields;
  }

  /** 命令回执和事件订阅者共享同一修订，完整快照取代此前的增量。 */
  private publish_event(event: AgentChatEvent): void {
    if (event.type === "snapshot_seed") this.recent_events.length = 0;
    this.recent_events.push(event);
    if (this.recent_events.length > AGENT_RECENT_EVENTS_LIMIT) this.recent_events.shift();
    this.options.publish(AGENT_CHAT_EVENT_TOPIC, { ...event, projectId: this.options.projectId });
  }

  /** 返回自起始修订之后的连续事件切片，缓存覆盖不足时省略以交由前端快照自愈。 */
  private events_since(from_revision: number): AgentChatEvent[] | undefined {
    if (from_revision >= this.revision) return undefined;
    const index = this.recent_events.findIndex((event) => event.revision > from_revision);
    if (index < 0) return undefined;
    const first = this.recent_events[index]!;
    if (first.type !== "snapshot_seed" && first.revision !== from_revision + 1) return undefined;
    return structuredClone(this.recent_events.slice(index));
  }

  /** 在命令执行前后记录修订窗口，统一返回附带同步增量事件的回执。 */
  private async with_ack(work: () => Promise<void> | void): Promise<AgentCommandAck> {
    const from_revision = this.revision;
    await work();
    return this.ack(from_revision);
  }

  /** 回执指向已发布的最新修订并附带同步事件，前端按修订与 SSE 幂等去重。 */
  private ack(from_revision?: number): AgentCommandAck {
    this.publish_snapshot();
    const events = from_revision === undefined ? undefined : this.events_since(from_revision);
    return events === undefined ? { revision: this.revision } : { revision: this.revision, events };
  }
  /** 只有可停止的产品轮次接受插队，空闲时发送仍受全局租约约束。 */
  private can_send_now(): boolean {
    const chat = this.chat;
    if (chat === null || chat.sealed || this.questions.has_pending) return false;
    const run = this.run;
    if (run === null) return true;
    const execution = run.execution;
    return (
      chat.can_stop &&
      run.interrupt === null &&
      execution.roundId !== null &&
      execution.acceptance === null &&
      !execution.controller.signal.aborted &&
      execution.phase !== "preparing" &&
      execution.phase !== "settling"
    );
  }
  /** 只有当前调度循环可以释放租约，迟到的清理不能影响下一次运行。 */
  private release(run: AgentRun): void {
    if (this.run !== run) return;
    this.run = null;
    if (this.chat?.execution === run.execution) this.chat.execution = null;
    this.runtime_gate.finish_runtime(run.execution.lease);
    this.publish_snapshot();
  }
  /** SDK 封闭后只重接当前会话，旧命令身份在等待前后均须有效。 */
  private async command_chat(chatId: unknown): Promise<AgentChat> {
    this.assert_chat_identity(chatId);
    if (this.chat === null || this.chat.sealed) {
      await this.ensure_chat();
      this.assert_chat_identity(chatId);
    }
    const chat = this.require_chat();
    chat.assert_usable();
    return chat;
  }

  /** 上传和命令等待同一次激活，关闭与重置也等待这道屏障。 */
  private ensure_chat(): Promise<void> {
    if (this.recovering !== null) return this.recovering;
    const work = this.record === null ? this.open_record(null) : this.reopen_chat();
    this.recovering = work.finally(() => {
      this.recovering = null;
    });
    return this.recovering;
  }

  /** 重接沿用已登记的文档键，工作区保持当前对话的身份。 */
  private async reopen_chat(): Promise<void> {
    await this.run?.settlement?.catch(() => {}); // 本轮故障已由执行结算记录。
    await this.chat?.close();
    this.assert_not_disposed();
    const record = this.record!;
    if (this.chat === null) await this.activate_record(record);
    else {
      this.chat = await this.create_chat(record.data.documentKey ?? record.id);
      this.publish_snapshot(true);
    }
  }

  /** 关闭保存事实并释放资源。目录删除只由显式重置和数量清理负责。 */
  private async close_chat(reason: AgentStopReason): Promise<void> {
    const chat = this.chat;
    const run = this.run;
    const execution = run?.execution;
    if (execution !== undefined) this.cancel_execution(chat, execution, reason);
    this.chat = null;
    this.workspace.cancel_uploads();
    this.workspace.invalidate_links();
    this.questions.reset();
    this.main_speed.tracker.reset();
    this.main_speed.updated_at = null;
    this.main_speed.snapshot = null;
    this.subagent_speeds.clear();
    this.published_subagent_metrics.clear();
    this.run_outputs = EMPTY_AGENT_RUN_OUTPUTS;
    this.completed_round = null;
    try {
      await run?.settlement;
    } finally {
      try {
        await chat?.close();
      } finally {
        await this.workspace.close();
      }
    }
  }

  /** 异步准备结束后复核执行身份与取消状态，阻断迟到写入。 */
  private assert_execution(execution: AgentExecution): void {
    if (this.execution !== execution || execution.controller.signal.aborted)
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "agent_message_invalidated" },
      });
    this.assert_not_disposed();
  }
  /** 工具只能使用当前有效执行持有的租约。 */
  private require_execution(): AgentExecution {
    const execution = this.execution;
    if (execution === null) throw new AppErrors.AppError("runtime.internal_invariant");
    this.assert_execution(execution);
    return execution;
  }
  /** SDK 会话未就绪时拒绝需要历史的命令。 */
  private require_chat(): AgentChat {
    if (this.chat === null) throw new AppErrors.AppError("request.validation_failed");
    return this.chat;
  }
  /** 新用户消息要求正文非空，图片在发送前解析。 */
  private read_message(value: unknown): AgentMessageInput {
    const message = normalize_agent_message_input(value);
    if (message === null) throw new AppErrors.AppError("request.validation_failed");
    return message;
  }
  /** 关闭后的命令统一返回生命周期错误。 */
  private assert_not_disposed(): void {
    if (this.disposed) throw new AppErrors.AppError("runtime.disposed");
  }
  /** 会话清理期间阻止命令进入即将失效的状态。 */
  private assert_available(): void {
    this.assert_not_disposed();
    if (this.resetting !== null) throw new AppErrors.AppError("runtime.busy");
  }
  /** 空对话已有工程身份，读取尚未创建的工作区文件按缺失处理。 */
  private assert_workspace_available(): void {
    this.assert_available();
    if (this.chat === null) throw new AppErrors.AppError("file.not_found");
  }
  /** 等待用户回答时暂停队列命令，保留当前提问上下文。 */
  private assert_queue_available(): void {
    this.assert_available();
    if (this.questions.has_pending) throw new AppErrors.AppError("runtime.busy");
  }
  /** 所有停止入口固定首次来源，并等待同一次 SDK 取消。 */
  private cancel_execution(
    chat: AgentChat | null,
    execution: AgentExecution,
    reason: AgentStopReason,
  ): void {
    if (execution.stop_reason !== null) return;
    execution.stop_reason = reason;
    chat?.log.request_stop(reason);
    const now = performance.now();
    this.main_speed.tracker.finish_round(now);
    this.main_speed.snapshot = null;
    // 停止瞬间先清空各子代理实时速度显示，保留累计统计供子会话结算写入终态均速。
    for (const slot of this.subagent_speeds.values()) {
      slot.tracker.finish_response(now);
      slot.updated_at = null;
      slot.snapshot = null;
    }
    execution.controller.abort();
    this.questions.reset();
    if (chat !== null) {
      execution.cancellation = chat.stop();
      void execution.cancellation.catch((error) => {
        chat.log.report_failure("cleanup", error);
        chat.log.flush();
      });
    }
    this.publish_snapshot();
  }
  /** 隐藏继续消息采用当前应用语言。 */
  private read_continue_text(): string {
    return format_i18n_message(
      resolve_app_locale(this.settings.read_setting()["app_language"]),
      "agent_runtime.message.continue",
    );
  }
}

/** 队列命令只接受非空稳定身份。 */
function read_queue_id(request: JsonRecord): string {
  const id = request["id"];
  if (typeof id !== "string" || id === "") {
    throw agent_queue_validation_error("agent_input_queue_invalid_id");
  }
  return id;
}

/** 修改请求在服务边界拆出身份与待归一化消息。 */
function read_queue_message_request(request: JsonRecord): {
  id: string;
  message: AgentMessageInput;
} {
  const message = normalize_agent_message_input(request["message"]);
  if (message === null) throw agent_queue_validation_error("agent_input_queue_invalid_message");
  return { id: read_queue_id(request), message };
}

/** 空 continue 不制造消息。携带 message 时仍复用完整用户消息边界。 */
function read_agent_continue_message(request: JsonRecord): AgentMessageInput | null {
  if (!Object.hasOwn(request, "message")) return null;
  const message = normalize_agent_message_input(request["message"]);
  if (message === null) throw agent_queue_validation_error("agent_continue_invalid_message");
  return message;
}

/** 队列校验错误复用公开 validation code，并把细分原因留给诊断。 */
function agent_queue_validation_error(reason: string): AppErrors.AppError {
  return new AppErrors.AppError("request.validation_failed", { diagnostic_context: { reason } });
}
