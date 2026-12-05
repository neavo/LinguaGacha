import { read_json_record, type JsonValue } from "../../domain/json";
import { read_model_connection, type ModelAuthMode } from "../../domain/model";
import { resolve_model_endpoint } from "../../domain/model-endpoint";
import type { BatchTaskRequestRecovery, BatchTaskRequestState } from "../../domain/batch-task";
import { AppError, log_error_from_message, type LogError } from "../../shared/error";
import type { LLMRequestFacts } from "../llm/llm-types";
import type { ModelProviderCatalogReader } from "../llm/model-capability";
import { create_provider_error } from "../network/provider-error";
import {
  ACP_AUTO_CONCURRENCY_INITIAL,
  ACP_AUTO_CONCURRENCY_MAX,
  AUTO_CONCURRENCY_INITIAL,
  AUTO_CONCURRENCY_MAX,
  AUTO_CONCURRENCY_MIN,
  RequestRate,
  resolve_request_limits,
} from "./request-rate";

const COOLDOWN_STEPS_MS = [15_000, 30_000, 60_000] as const; // 连续故障的阶梯冷却时长
const HTTP_TOO_MANY_REQUESTS = 429; // HTTP 限流状态码
type RequestLimits = ReturnType<typeof resolve_request_limits>; // 解析后的单桶并发与 RPM 限额
type RequestUsage = Pick<
  Required<LLMRequestFacts>,
  "input_tokens" | "reasoning_tokens" | "output_tokens" | "usage_complete"
>; // 单次逻辑请求累计的 token 用量

type RequestChannel = {
  failures: number; // 一波在途故障只记一次，单次探测失败才推进。
  state: "ready" | "draining" | "cooling" | "probing"; // 通道恢复状态机
  available_at: number; // 冷却结束允许恢复探测的时间戳
};

/** 批次打开配额会话时的基础运行参数。 */
interface RunOptions {
  model: JsonValue; // 目标模型配置快照
  timeout_ms: number; // 单次请求超时毫秒数
  on_state: (state: BatchTaskRequestState) => void; // 在途数与冷却状态回调
  on_failure: (error: LogError) => void; // 故障日志上报回调
}

/** 含派发器与条目失败判定的完整会话选项。 */
interface SessionOptions<Input, Result extends LLMRequestFacts> extends RunOptions {
  dispatch: (input: Input, signal: AbortSignal) => Promise<Result>; // 实际执行单条请求
  is_item_failure?: (result: Result) => boolean; // 区分业务解析失败与网络成功
  on_attempt?: (result: Result) => void; // 每次尝试完成后的观测钩子
}

export interface RequestPoolSession<Input, Result extends LLMRequestFacts> {
  /** 上游用共享额度约束待发送的工作量。 */
  read_concurrency_limit(): number;
  /** 同一逻辑请求在供应商恢复后继续重试。 */
  request(input: Input, signal: AbortSignal): Promise<Result>;
  /** 本批收尾后解除会话，释放本批观察者。 */
  close(): void;
}

/** 单个活跃批次在配额桶内的运行态与待派发队列。 */
type RequestRun = {
  limits: RequestLimits; // 本批声明的并发与 RPM 上限
  controller: AbortController; // 关闭或释放会话时取消本批所有在途请求
  timeout_ms: number; // 本批请求超时毫秒数
  in_flight: number; // 本批当前在途请求数
  queue: PendingRequest[]; // 本批等待配额的 FIFO 队列
  on_state: RunOptions["on_state"]; // 状态回调
  on_failure: RunOptions["on_failure"]; // 失败回调
  state?: BatchTaskRequestState; // 最近一次对外发布的去重状态
};

/** 排队等待配额的单条逻辑请求。 */
type PendingRequest = {
  signal: AbortSignal; // 调用方取消信号
  abort: () => void; // 响应取消的清理回调
  reject: (error: unknown) => void; // 拒绝调用方 Promise
  usage: RequestUsage; // 跨重试累计的 token 用量
  attempt: () => Promise<{
    result: LLMRequestFacts;
    item_failure: boolean;
    resolve: (usage: RequestUsage, cancelled?: boolean) => void;
  }>; // 发起一次底层请求尝试
};

/** 批量翻译与通用请求共享远端配额，派发仍沿用各批次的执行配置。 */
export class BatchRequestPool {
  /** 注入供应商目录以归并远端接入点配额桶。 */
  constructor(private readonly providers: ModelProviderCatalogReader) {}
  private readonly buckets = new Map<string, RequestBucket>(); // 接入点指纹 -> 共享配额桶
  private disposed = false; // 退出标记，阻止释放后新开会话

  /** 每个批次打开一个会话，配置只在此处归并到远端配额。 */
  public open_session<Input, Result extends LLMRequestFacts>(
    options: SessionOptions<Input, Result>,
  ): RequestPoolSession<Input, Result> {
    if (this.disposed) throw new AppError("runtime.disposed");
    const model = read_json_record(options.model);
    const rule = this.providers.resolve(model["provider"]);
    const configured = read_model_connection(model, rule);
    const auth = configured.auth;
    const limits = resolve_request_limits(model["threshold"], auth);
    // ACP 的所有型号共用本机账户；HTTP 按远端根地址、模型与凭据在进程内私有 Map 分桶。
    let bucket_key = "antigravity-acp";
    if (auth !== "agyacp") {
      const endpoint = resolve_model_endpoint(
        configured.api_url,
        configured.protocol,
        configured.model_id,
        auth,
      );
      const fingerprint = auth === "siwc" ? "siwc" : configured.api_key;
      bucket_key = JSON.stringify([endpoint.base_url, endpoint.model_id, fingerprint]);
    }
    let bucket = this.buckets.get(bucket_key);
    if (bucket === undefined) {
      bucket = new RequestBucket(limits, auth);
      this.buckets.set(bucket_key, bucket);
    }
    return bucket.open_session(options, limits);
  }

  /** 应用退出时清理全部配额桶。 */
  public dispose(): void {
    this.disposed = true;
    for (const bucket of this.buckets.values()) bucket.dispose();
    this.buckets.clear();
  }
}

/** 并发、速率和冷却状态由同一配额桶协调。 */
class RequestBucket {
  private readonly runs = new Set<RequestRun>(); // 当前挂载到本桶的所有活跃批次
  private readonly waiting = new Set<RequestRun>(); // 有积压的批次按加入顺序轮转。
  private readonly channel: RequestChannel = { state: "ready", failures: 0, available_at: 0 }; // 桶级故障冷却状态
  private readonly rate: RequestRate; // 令牌桶限速器
  private in_flight = 0; // 本桶总在途请求数
  private concurrency_limit: number; // 当前生效的并发上限
  private concurrency_version = 0; // 旧额度下派发的回执不参与新一轮升降档。
  private recovery_retry_count = 0; // 当前故障周期累计探测重试次数
  private timer: ReturnType<typeof setTimeout> | undefined; // 限速或冷却唤醒定时器

  /** 速率时钟跨批次保留，同一桶独占并发升降档。 */
  constructor(
    private limits: RequestLimits,
    private readonly auth: ModelAuthMode,
  ) {
    this.concurrency_limit = limits.concurrency_limit;
    this.rate = new RequestRate({ rps_limit: this.concurrency_limit, rpm_limit: limits.rpm_limit });
  }

  /** 会话拥有本批 FIFO 和取消信号，同桶按会话轮转。 */
  public open_session<Input, Result extends LLMRequestFacts>(
    options: SessionOptions<Input, Result>,
    limits: RequestLimits,
  ): RequestPoolSession<Input, Result> {
    // 上一批遗留的冷却已到期时复位故障历史，避免新批次首条请求误报重试。
    if (
      this.runs.size === 0 &&
      this.in_flight === 0 &&
      this.channel.state === "cooling" &&
      Date.now() >= this.channel.available_at
    ) {
      this.restore_channel();
      this.recovery_retry_count = 0;
    }
    const { timeout_ms, on_state, on_failure, dispatch, on_attempt, is_item_failure } = options;
    const run: RequestRun = {
      limits,
      controller: new AbortController(),
      timeout_ms,
      in_flight: 0,
      queue: [],
      on_state,
      on_failure,
    };
    this.runs.add(run);
    this.update_limits();
    return {
      read_concurrency_limit: () => this.concurrency_limit,
      request: (input, request_signal) => {
        const signal = AbortSignal.any([request_signal, run.controller.signal]);
        if (signal.aborted) return Promise.reject(new AppError("runtime.cancelled"));
        return new Promise<Result>((resolve, reject) => {
          const pending: PendingRequest = {
            signal,
            reject,
            usage: { input_tokens: 0, reasoning_tokens: 0, output_tokens: 0, usage_complete: true },
            attempt: async () => {
              const result = await dispatch(input, signal);
              on_attempt?.(result);
              return {
                result,
                item_failure: is_item_failure?.(result) === true,
                resolve: (usage, cancelled = result.cancelled) =>
                  resolve({ ...result, ...usage, cancelled }),
              };
            },
            abort: () => {
              const index = run.queue.indexOf(pending);
              if (index < 0) return; // 在途请求由传输层响应取消。
              run.queue.splice(index, 1);
              if (run.queue.length === 0) this.waiting.delete(run);
              this.reject_cancelled(pending);
              this.dispatch();
            },
          };
          signal.addEventListener("abort", pending.abort, { once: true });
          this.enqueue(run, pending);
          this.dispatch();
        });
      },
      close: () => {
        if (run.controller.signal.aborted) return;
        this.runs.delete(run);
        this.update_limits();
        this.waiting.delete(run);
        for (const pending of run.queue.splice(0)) this.reject_cancelled(pending);
        run.controller.abort();
        this.dispatch();
      },
    };
  }

  /** 同一远端资源遵守活跃批次中最严格的显式额度；全自动批次共用探测结果。 */
  private update_limits(): void {
    if (this.runs.size === 0) return;
    let concurrency = Infinity;
    let rpm = Infinity;
    for (const { limits } of this.runs) {
      if (!limits.auto_concurrency) concurrency = Math.min(concurrency, limits.concurrency_limit);
      if (limits.rpm_limit) rpm = Math.min(rpm, limits.rpm_limit);
    }
    const auto_initial =
      this.auth === "agyacp" ? ACP_AUTO_CONCURRENCY_INITIAL : AUTO_CONCURRENCY_INITIAL; // ACP 采用更温和的冷启动并发
    const next = {
      auto_concurrency: concurrency === Infinity,
      concurrency_limit: concurrency === Infinity ? auto_initial : concurrency,
      rpm_limit: rpm === Infinity ? 0 : rpm,
    };
    const concurrency_limit =
      next.auto_concurrency && this.limits.auto_concurrency
        ? this.concurrency_limit
        : next.concurrency_limit;
    if (
      next.auto_concurrency !== this.limits.auto_concurrency ||
      next.concurrency_limit !== this.limits.concurrency_limit
    )
      this.concurrency_version++;
    if (next.rpm_limit !== this.limits.rpm_limit) this.rate.set_rpm_limit(next.rpm_limit);
    if (concurrency_limit !== this.concurrency_limit) {
      this.concurrency_limit = concurrency_limit;
      this.rate.set_rps_limit(concurrency_limit);
    }
    this.limits = next;
  }

  /** 清空队列后再中止在途请求，关闭期间不再派发。 */
  public dispose(): void {
    const runs = [...this.runs];
    this.runs.clear();
    for (const run of this.waiting)
      for (const pending of run.queue.splice(0)) this.reject_cancelled(pending);
    this.waiting.clear();
    for (const run of runs) run.controller.abort();
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 待发请求没有传输结果，用统一取消错误结算。 */
  private reject_cancelled(pending: PendingRequest): void {
    pending.signal.removeEventListener("abort", pending.abort);
    pending.reject(new AppError("runtime.cancelled"));
  }

  /** 重试优先于本批还未开始的请求，会话在轮转中的位置照旧。 */
  private enqueue(run: RequestRun, pending: PendingRequest, retry = false): void {
    if (retry) run.queue.unshift(pending);
    else run.queue.push(pending);
    this.waiting.add(run);
  }

  /** 每次取得并发、通道和速率许可后只派发一项。 */
  private dispatch(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.channel.state === "ready") this.recovery_retry_count = 0;
    if (this.runs.size === 0 && this.in_flight === 0 && this.waiting.size === 0) {
      this.concurrency_limit = this.limits.concurrency_limit;
      this.rate.set_rps_limit(this.concurrency_limit);
      return;
    }
    while (this.in_flight < this.concurrency_limit) {
      const run = this.waiting.values().next().value;
      if (run === undefined) break;
      const { queue } = run;
      const pending = queue[0]!;
      if (pending.signal.aborted) {
        queue.shift();
        if (queue.length === 0) this.waiting.delete(run);
        this.reject_cancelled(pending);
        continue;
      }
      const now = Date.now();
      const delay = this.read_dispatch_delay(now);
      if (delay > 0) {
        if (Number.isFinite(delay))
          this.timer = setTimeout(() => this.dispatch(), Math.ceil(delay));
        break;
      }
      queue.shift();
      this.waiting.delete(run);
      if (queue.length > 0) this.waiting.add(run);
      const channel = this.channel;
      if (channel.state === "cooling") {
        this.recovery_retry_count += 1;
        channel.state = "probing";
        channel.available_at = 0;
      }
      run.in_flight += 1;
      this.in_flight += 1;
      this.rate.consume_dispatch_permit(now);
      void this.execute(run, pending);
    }
    this.publish_states();
  }

  /** 同桶共用恢复截止时间，空闲会话只报告自身压力。 */
  private publish_states(): void {
    const recovery = this.read_recovery();
    for (const run of this.runs) {
      const current = run.in_flight > 0 || this.waiting.has(run) ? recovery : null;
      const previous = run.state;
      const last = previous?.request_recovery;
      if (
        previous?.request_in_flight_count === run.in_flight &&
        last?.phase === current?.phase &&
        (current?.phase !== "waiting" ||
          (last?.phase === "waiting" &&
            last.retry_at === current.retry_at &&
            last.retry_count === current.retry_count))
      )
        continue;
      run.state = { request_in_flight_count: run.in_flight, request_recovery: current };
      run.on_state(run.state);
    }
  }

  /** 探测期间等待在途请求结束，冷却到期后仍遵守速率限制。 */
  private read_dispatch_delay(now: number): number {
    const delay =
      this.channel.state === "ready"
        ? 0
        : this.channel.state === "cooling"
          ? Math.max(0, this.channel.available_at - now)
          : Infinity;
    return Math.max(delay, this.rate.get_dispatch_permit_delay_ms(now));
  }

  /** 通道冷却或探测时向等待者发布恢复状态。 */
  private read_recovery(): BatchTaskRequestRecovery | null {
    if (this.channel.state === "ready" || this.channel.state === "draining") return null;
    if (this.channel.state === "probing") return { phase: "retrying" };
    if (this.waiting.size === 0) return null;
    const now = Date.now();
    return {
      phase: "waiting",
      retry_count: this.recovery_retry_count,
      retry_at: now + Math.ceil(this.read_dispatch_delay(now)),
    };
  }

  /** 结算一次物理尝试，重试时累计同一请求的用量。 */
  private async execute(run: RequestRun, pending: PendingRequest): Promise<void> {
    const channel = this.channel;
    const version = this.concurrency_version;
    let retry = false;
    try {
      const { result, resolve, item_failure } = await pending.attempt();
      pending.usage.usage_complete &&= result.usage_complete === true;
      for (const field of ["input_tokens", "reasoning_tokens", "output_tokens"] as const)
        pending.usage[field] += result[field];
      if (pending.signal.aborted || result.cancelled) {
        resolve(pending.usage, true);
      } else if (result.timeout || result.request_error !== undefined) {
        run.on_failure(result.request_error ?? log_error_from_message("Model request timed out."));
        // 仅账户制模式（`siwc`/`agyacp`）在耗尽全部冷却阶梯后触发熔断，避免持续消耗共享账号配额。
        const exhausted = this.auth !== "key" && channel.failures >= COOLDOWN_STEPS_MS.length;
        if (result.retryable === false || exhausted) {
          if (exhausted) {
            channel.state = "cooling";
            channel.available_at = Date.now() + COOLDOWN_STEPS_MS.at(-1)!;
          }
          if (!item_failure)
            throw create_provider_error(
              result.request_error?.message ?? "Model request timed out.",
              result.http_status,
              { retryable: false, failure: result.request_error },
            );
          if (channel.state !== "cooling") this.restore_channel();
          resolve(pending.usage);
        } else {
          if (result.http_status === HTTP_TOO_MANY_REQUESTS) {
            this.adjust_concurrency(version, false);
            const delay = Math.min(result.retry_after_ms ?? 0, run.timeout_ms);
            channel.available_at = Math.max(
              channel.available_at,
              (result.http_received_at ?? Date.now()) + delay,
            );
          }
          channel.failures = channel.state === "probing" ? channel.failures + 1 : 1;
          channel.state = "draining";
          retry = true;
        }
      } else {
        this.adjust_concurrency(version, true);
        this.restore_channel();
        resolve(pending.usage);
      }
    } catch (error) {
      pending.reject(error);
    } finally {
      run.in_flight -= 1;
      this.in_flight -= 1;
      if (channel.state === "probing") {
        // 取消或异常结束的探测不增加退避，下一批可继续探测。
        channel.state = "cooling";
        channel.available_at = Date.now();
      } else if (this.in_flight === 0 && channel.state === "draining") {
        if (channel.failures === 0) channel.state = "ready";
        else {
          channel.state = "cooling";
          const delay =
            COOLDOWN_STEPS_MS[Math.min(channel.failures, COOLDOWN_STEPS_MS.length) - 1]!;
          channel.available_at = Math.max(channel.available_at, Date.now() + delay);
        }
      }
      if (retry && !pending.signal.aborted) this.enqueue(run, pending, true);
      else if (retry) this.reject_cancelled(pending);
      else pending.signal.removeEventListener("abort", pending.abort);
      this.dispatch();
    }
  }

  /** 成功回执清空故障历史，在途旧请求仍需完成收束。 */
  private restore_channel(): void {
    const channel = this.channel;
    channel.failures = 0;
    channel.available_at = 0;
    if (channel.state !== "draining") channel.state = "ready";
  }

  /** 同一波 429 只降档一次，降档前的成功回执也不回抬额度。 */
  private adjust_concurrency(version: number, success: boolean): void {
    if (!this.limits.auto_concurrency || version !== this.concurrency_version) return;
    if (success) {
      const auto_max = this.auth === "agyacp" ? ACP_AUTO_CONCURRENCY_MAX : AUTO_CONCURRENCY_MAX; // ACP 账号制通道独立封顶，防爬坡过高
      this.concurrency_limit = Math.min(auto_max, this.concurrency_limit + 1);
    } else {
      this.concurrency_limit = Math.max(
        AUTO_CONCURRENCY_MIN,
        Math.floor(this.concurrency_limit / 2),
      );
      this.concurrency_version += 1;
    }
    this.rate.set_rps_limit(this.concurrency_limit);
  }
}
