import { ProxyDispatcher } from "./proxy-dispatcher";
import type { ProxyResolver } from "./proxy-route";

type ProxyRequestInit = RequestInit & { dispatcher: ProxyDispatcher };

/** 供 main 与 backend 复用的代理 HTTP/1.1 客户端，路由与连接池归自有调度器管理。 */
export class ProxyHttpClient {
  private readonly dispatcher: ProxyDispatcher; // 按宿主路由动态分派的 Undici 独立连接池。
  private readonly redirects: "error" | "request"; // error 禁止自动跳转，request 遵循调用方选项。
  private readonly base_fetch = globalThis.fetch; // 安装全局入口前捕获原生 fetch。
  private previous_fetch: typeof globalThis.fetch | null = null; // 卸载时恢复原全局 fetch。
  private disposal: Promise<void> | null = null; // 重复释放共享同一次连接池收尾。

  /** 创建独占调度器，入口只额外决定是否允许重定向。 */
  public constructor(
    resolver: ProxyResolver,
    options: { redirects: "error" | "request" } = { redirects: "error" },
  ) {
    this.redirects = options.redirects;
    this.dispatcher = new ProxyDispatcher(resolver);
  }

  /** 重定向和取消遵循 Undici 请求语义，redirects 为 error 时强制禁止自动重定向。 */
  public readonly fetch: typeof globalThis.fetch = async (input, init) => {
    if (this.disposal !== null) throw new Error("Proxy HTTP client is disposed.");
    return this.base_fetch(input, {
      ...init,
      dispatcher: this.dispatcher,
      ...(this.redirects === "error" ? { redirect: "error" as const } : {}),
    } as ProxyRequestInit);
  };

  /** 将当前客户端安装为所在线程的全局 fetch，供第三方 SDK 共享应用代理。 */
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
