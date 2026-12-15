import { estimate_text_tokens } from "../llm/token-counter";

const WINDOW_MS = 1000;
const MIN_SPAN_MS = 100;
type TokenSample = { start: number; end: number; tokens: number };

/** 流式增量按字符权重累计测速，响应结束时以真实 `usage.output` 校准回合均速。 */
export class AgentTokenSpeed {
  private samples: TokenSample[] = []; // 最近窗口内的分批计数
  private pending_tokens = 0; // 尚未发布的增量
  private response_start: number | null = null; // 首个有效增量时刻
  private counted_at = 0; // 上一批结束时刻，包含两批间的输出停顿
  private response_tokens = 0; // 包含已滑出窗口的所有已发布样本。
  private total_tokens = 0;
  private total_ms = 0; // 仅累计模型生成时间，排除工具和首段等待

  /** 新回合清除响应采样与累计统计。 */
  public reset(): void {
    this.clear_response();
    this.total_tokens = 0;
    this.total_ms = 0;
  }

  /** 首个非空增量启动计时，发布前只累计估算值。 */
  public record(delta: string, now: number): void {
    if (delta === "") return;
    if (this.response_start === null) {
      this.response_start = now;
      this.counted_at = now;
    }
    this.pending_tokens += estimate_text_tokens(delta);
  }

  /** 由服务的同一个更新节奏触发入窗和显示，停顿期间不主动计算。 */
  public measure(now: number): number | null {
    if (this.pending_tokens > 0) {
      // 采样跨度包含两次发布之间的停顿，避免集中发布时出现速度尖峰。
      this.samples.push({ start: this.counted_at, end: now, tokens: this.pending_tokens });
      this.response_tokens += this.pending_tokens;
      this.counted_at = now;
      this.pending_tokens = 0;
    }
    this.samples = this.samples.filter((sample) => sample.end >= now - WINDOW_MS);
    const first = this.samples[0];
    if (first === undefined) return null;
    const tokens = this.samples.reduce((total, sample) => total + sample.tokens, 0);
    return (tokens * 1000) / Math.max(now - first.start, MIN_SPAN_MS);
  }

  /** 每次模型响应独立结算，工具执行和下一次首段输出前的等待自然排除。 */
  public finish_response(now: number, output_tokens?: number): void {
    if (this.response_start !== null) {
      this.total_ms += now - this.response_start;
      // SDK 未取得 usage 时初始化为零，不能用它覆盖已经观察到的输出。
      this.total_tokens +=
        output_tokens !== undefined && Number.isFinite(output_tokens) && output_tokens > 0
          ? output_tokens
          : this.response_tokens + this.pending_tokens;
    }
    this.clear_response();
  }

  /** 停止时先结算开放响应，保留累计值供失败后的 `continue` 复用。 */
  public finish_round(now: number): number | null {
    this.finish_response(now);
    return this.total_ms > 0 ? (this.total_tokens * 1000) / this.total_ms : null;
  }

  /** 响应边界只清除局部数据，回合累计留给最终平均值。 */
  private clear_response(): void {
    this.samples = [];
    this.pending_tokens = 0;
    this.response_start = null;
    this.response_tokens = 0;
  }
}
