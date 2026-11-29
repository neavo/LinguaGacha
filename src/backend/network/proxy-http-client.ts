import { ProxyDispatcher } from "../../native/proxy-dispatcher";
import type { ProxyResolver } from "../../native/proxy-route";

type ProxyRequestInit = RequestInit & { dispatcher: ProxyDispatcher };

/** 当前线程唯一的普通 HTTP 入口，路由与传输资源统一归自有调度器管理。 */
export class ProxyHttpClient {
  private readonly dispatcher: ProxyDispatcher;
  private readonly redirects: "error" | "request";
  private readonly base_fetch = globalThis.fetch;
  private previous_fetch: typeof globalThis.fetch | null = null;
  private disposal: Promise<void> | null = null;

  /** 创建独占调度器，入口只额外决定是否允许重定向。 */
  public constructor(
    resolver: ProxyResolver,
    options: { redirects: "error" | "request" } = { redirects: "error" },
  ) {
    this.redirects = options.redirects;
    this.dispatcher = new ProxyDispatcher(resolver);
  }

  /** 重定向和取消遵循 Undici 请求语义，后端入口额外禁止自动重定向。 */
  public readonly fetch: typeof globalThis.fetch = async (input, init) => {
    if (this.disposal !== null) throw new Error("Proxy HTTP client is disposed.");
    return this.base_fetch(input, {
      ...init,
      dispatcher: this.dispatcher,
      ...(this.redirects === "error" ? { redirect: "error" as const } : {}),
    } as ProxyRequestInit);
  };

  /** Backend 线程只有一个普通 HTTP transport，第三方 SDK 也从同一全局入口取用。 */
  public install_as_global_fetch(): void {
    if (this.disposal !== null || this.previous_fetch !== null) {
      throw new Error("Proxy HTTP client cannot be installed in its current state.");
    }
    this.previous_fetch = globalThis.fetch;
    globalThis.fetch = this.fetch;
  }

  /** 同步恢复全局对象并停止派发，重复释放等待同一次调度器收尾。 */
  public dispose(): Promise<void> {
    if (this.disposal !== null) return this.disposal;
    if (this.previous_fetch !== null) {
      globalThis.fetch = this.previous_fetch;
      this.previous_fetch = null;
    }
    this.disposal = this.dispatcher.close();
    return this.disposal;
  }
}
