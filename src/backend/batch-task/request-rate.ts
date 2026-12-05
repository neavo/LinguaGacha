import { read_json_integer, read_json_record } from "../../domain/json";
import type { ModelAuthMode } from "../../domain/model";

export const AUTO_CONCURRENCY_INITIAL = 4; // 通用自动并发冷启动额度
export const AUTO_CONCURRENCY_MIN = 1; // 自动并发降档下限
export const AUTO_CONCURRENCY_MAX = 16; // 通用自动并发爬坡上限
export const ACP_AUTO_CONCURRENCY_INITIAL = 2; // ACP 账号自动并发起步值，温和起跑
export const ACP_AUTO_CONCURRENCY_MAX = 4; // ACP 账号自动并发封顶，贴合桌面多任务上限
const ONE_MINUTE_MS = 60_000; // RPM 间隔换算基准（毫秒）
const ONE_SECOND_MS = 1_000; // RPS 令牌补充基准（毫秒）
interface RequestRateOptions {
  rpm_limit?: number; // 每分钟请求数上限，0 或省略表示不设 RPM 间隔
  rps_limit: number; // 默认每秒令牌补充速率与令牌桶容量
}

/** 请求桶跨批次保留的速率时钟。 */
export class RequestRate {
  private rps_limit: number; // 默认发起速率与令牌容量，由调度器同步当前并发。
  private rpm_permit_interval_ms = 0; // 零表示使用默认令牌桶。
  private last_dispatch_at: number | null = null; // 同桶切换 RPM 设置时仍沿用真实的上次派发时间。
  private hidden_rps_tokens: number; // 默认 RPS 的剩余启动资格，升档保留余额。
  private hidden_rps_refilled_at: number; // 余额已结算到的时间，调整速率前按旧值结算。
  /** 使用已解析的额度初始化冷启动资格，后续只在真实派发时扣减。 */
  public constructor(options: RequestRateOptions) {
    this.rps_limit = options.rps_limit;
    this.set_rpm_limit(options.rpm_limit ?? 0);
    this.hidden_rps_tokens = this.rps_limit;
    this.hidden_rps_refilled_at = Date.now();
  }

  /** 先按旧速率结算；升档不赠送令牌，降档裁剪已有余额。 */
  public set_rps_limit(limit: number): void {
    this.refill_hidden_rps_tokens(Date.now());
    this.rps_limit = limit;
    this.hidden_rps_tokens = Math.min(this.hidden_rps_tokens, limit);
  }

  /** 调整同桶活跃批次的 RPM，沿用上次真实派发时间。 */
  public set_rpm_limit(limit: number): void {
    this.rpm_permit_interval_ms = limit > 0 ? ONE_MINUTE_MS / limit : 0;
  }

  /** 距离下一次启动资格的等待时间；查询不消耗资格。 */
  public get_dispatch_permit_delay_ms(now = Date.now()): number {
    if (this.rpm_permit_interval_ms > 0)
      return this.last_dispatch_at === null
        ? 0
        : Math.max(0, this.last_dispatch_at + this.rpm_permit_interval_ms - now);
    this.refill_hidden_rps_tokens(now);
    if (this.hidden_rps_tokens >= 1) {
      return 0;
    }
    return ((1 - this.hidden_rps_tokens) / this.rps_limit) * ONE_SECOND_MS;
  }

  /**
   * 消耗一次启动许可；RPM 推进下一次时间点，无 RPM 则扣减隐藏 RPS 令牌。
   */
  public consume_dispatch_permit(acquired_at: number): void {
    this.last_dispatch_at = acquired_at;
    if (this.rpm_permit_interval_ms > 0) return;
    this.refill_hidden_rps_tokens(acquired_at);
    this.hidden_rps_tokens = Math.max(0, this.hidden_rps_tokens - 1);
  }

  /**
   * 按最终并发值补充隐藏 RPS 令牌；令牌上限保证冷启动最多填满并发。
   */
  private refill_hidden_rps_tokens(current_time: number): void {
    const elapsed_ms = current_time - this.hidden_rps_refilled_at;
    if (elapsed_ms <= 0) {
      return;
    }
    const refill_tokens = (elapsed_ms / ONE_SECOND_MS) * this.rps_limit;
    this.hidden_rps_tokens = Math.min(this.rps_limit, this.hidden_rps_tokens + refill_tokens);
    this.hidden_rps_refilled_at = current_time;
  }
}

/** ACP 始终全自动托管；其余模式显式并发优先，其次 RPM，两者均为零时由请求池自动探测。 */
export function resolve_request_limits(
  threshold_value: unknown,
  auth?: ModelAuthMode,
): Readonly<{
  auto_concurrency: boolean;
  concurrency_limit: number;
  rpm_limit: number;
}> {
  if (auth === "agyacp") {
    return {
      auto_concurrency: true,
      concurrency_limit: ACP_AUTO_CONCURRENCY_INITIAL,
      rpm_limit: 0,
    };
  }
  const threshold = read_json_record(threshold_value);
  const concurrency_limit = Math.max(0, read_json_integer(threshold["concurrency_limit"], 0));
  const rpm_limit = Math.max(
    0,
    read_json_integer(threshold["rpm_limit"] ?? threshold["rpm_threshold"], 0),
  );
  const fixed_limit = concurrency_limit || rpm_limit;
  return {
    auto_concurrency: fixed_limit === 0,
    concurrency_limit: fixed_limit || AUTO_CONCURRENCY_INITIAL,
    rpm_limit,
  };
}
