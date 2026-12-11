import { once } from "node:events";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SocksClient } from "socks";
import { ProxyDispatcher } from "./proxy-dispatcher";
import { resolve_proxy_route, type ProxyResolver } from "./proxy-route";

const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000; // 子进程连上代理桥后，上游仍可能没有完成握手。

/** 外部子进程只看到本次本机代理，不继承宿主可能冲突的代理与直连例外。 */
export function apply_local_proxy_env(
  source: NodeJS.ProcessEnv,
  proxy_url: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (!/^(?:http|https|all|no)_proxy$/iu.test(name)) env[name] = value;
  }
  return {
    ...env,
    HTTP_PROXY: proxy_url,
    http_proxy: proxy_url,
    HTTPS_PROXY: proxy_url,
    https_proxy: proxy_url,
  };
}

/** 本机子进程的 HTTP 代理桥接应用路由，连接随所属操作一起收尾。 */
export class LocalProxyServer {
  private readonly server = http.createServer();
  private readonly sockets = new Set<Duplex>(); // CONNECT 建立后，隧道独立于 HTTP 请求存活。
  private readonly operations = new Set<Promise<void>>(); // 路由解析可能还没有创建连接，也必须排空。
  private readonly controller = new AbortController();
  private readonly dispatcher: ProxyDispatcher;
  private endpoint = "";
  private closing: Promise<void> | null = null;

  /** 两类代理请求共享路由解析、失败响应与生命周期。 */
  private constructor(private readonly resolver: ProxyResolver) {
    this.dispatcher = new ProxyDispatcher(resolver);
    this.server.on("connection", (socket) => this.track(socket));
    this.server.on("request", (request, response) => {
      this.execute(
        () => this.forward(request, response),
        () => {
          if (!response.headersSent) response.writeHead(502);
          response.end();
        },
      );
    });
    this.server.on("connect", (request, socket, head) => {
      this.execute(
        () => this.tunnel(request, socket, head),
        () => socket.destroy(),
      );
    });
  }

  /** HTTP 转发保留原始载荷，避免自动解压改变响应头与内容的对应关系。 */
  private async forward(request: IncomingMessage, response: http.ServerResponse): Promise<void> {
    const target = new URL(request.url ?? "");
    if (target.protocol !== "http:" && target.protocol !== "https:")
      throw new Error("Unsupported proxy target protocol.");
    const headers: http.OutgoingHttpHeaders = { ...request.headers, host: target.host };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const disconnected = new AbortController();
    const on_close = (): void => {
      if (!response.writableFinished)
        disconnected.abort(new Error("Local proxy client disconnected."));
    };
    response.once("close", on_close);
    try {
      const method = request.method ?? "GET";
      const incoming = await this.dispatcher.request({
        origin: target.origin,
        path: target.pathname + target.search,
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? null : request,
        signal: AbortSignal.any([this.controller.signal, disconnected.signal]),
      });
      try {
        response.writeHead(incoming.statusCode, incoming.headers);
        await pipeline(incoming.body, response);
      } catch (error) {
        // 写响应头或流转发提前失败时主动销毁上游响应体，及时归还连接池槽位。
        incoming.body.destroy();
        throw error;
      }
    } finally {
      response.removeListener("close", on_close);
    }
  }

  /** CONNECT 只提供目标主机与端口，HTTPS 隧道无法应用路径规则；转发原始字节，目标 TLS 由调用方与目标端完成。 */
  private async tunnel(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const target = new URL(`https://${request.url}`);
    const disconnected = new AbortController();
    const handshake = new AbortController();
    const on_disconnect = (): void => disconnected.abort(new Error("Proxy client disconnected."));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    // CONNECT 升级后的套接字保留半开语义：客户端发 FIN 先触发 end，连接销毁才触发 close。
    socket.once("end", on_disconnect);
    socket.once("close", on_disconnect);
    try {
      const signal = AbortSignal.any([
        this.controller.signal,
        disconnected.signal,
        handshake.signal,
      ]);
      const route = await resolve_proxy_route(this.resolver, target.href, signal);
      signal.throwIfAborted();
      // TCP、代理 TLS 和代理协商共用一段时限，建立的隧道由所属操作关闭。
      timeout = setTimeout(
        () => handshake.abort(new Error(`Upstream CONNECT timed out: ${target.host}`)),
        UPSTREAM_CONNECT_TIMEOUT_MS,
      );
      const hostname = target.hostname.replace(/^\[|\]$/gu, "");
      const port = Number(target.port || 443);
      let upstream: Duplex;
      let initial: Buffer = Buffer.alloc(0);
      if (route.kind === "direct") {
        upstream = await this.connect(hostname, port, signal);
      } else if (route.kind === "socks5") {
        const proxy = new URL(route.uri);
        const transport = await this.connect(proxy.hostname, Number(proxy.port || 1080), signal);
        upstream = (
          await SocksClient.createConnection({
            command: "connect",
            destination: { host: hostname, port },
            existing_socket: transport,
            proxy: {
              host: proxy.hostname,
              port: Number(proxy.port || 1080),
              type: 5,
              userId: decodeURIComponent(proxy.username),
              password: decodeURIComponent(proxy.password),
            },
          })
        ).socket;
      } else {
        const proxy = new URL(route.uri);
        const authority = `${target.hostname}:${port}`;
        const headers: http.OutgoingHttpHeaders = { host: authority };
        if (proxy.username || proxy.password)
          headers["proxy-authorization"] =
            `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
        proxy.username = "";
        proxy.password = "";
        const tunnel = await new Promise<{ socket: Duplex; head: Buffer }>((resolve, reject) => {
          const outgoing = (proxy.protocol === "https:" ? https : http).request(proxy, {
            method: "CONNECT",
            path: authority,
            headers,
            // CONNECT 的 Host 是目标，TLS 证书仍须核对上游代理身份。
            servername: net.isIP(proxy.hostname.replace(/^\[|\]$/gu, "")) ? "" : proxy.hostname,
            signal,
          });
          outgoing.once("error", reject);
          outgoing.once("connect", (response, connected, head) => {
            this.track(connected);
            if (response.statusCode !== 200) {
              connected.destroy();
              reject(new Error(`Upstream CONNECT failed: ${response.statusCode}`));
            } else resolve({ socket: connected, head });
          });
          outgoing.end();
        });
        upstream = tunnel.socket;
        initial = tunnel.head;
      }
      signal.throwIfAborted();
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      if (initial.length) socket.write(initial);
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
      upstream.pipe(socket).pipe(upstream);
    } finally {
      clearTimeout(timeout);
      socket.removeListener("end", on_disconnect);
      socket.removeListener("close", on_disconnect);
    }
  }

  /** 监听成功后才向子进程提供本次独占的回环端点。 */
  public static async start(resolver: ProxyResolver): Promise<LocalProxyServer> {
    const proxy = new LocalProxyServer(resolver);
    await new Promise<void>((resolve, reject) => {
      proxy.server.once("error", reject);
      proxy.server.listen(0, "127.0.0.1", () => {
        proxy.server.removeListener("error", reject);
        resolve();
      });
    });
    const address = proxy.server.address();
    if (address === null || typeof address === "string")
      throw new Error("Invalid local proxy address.");
    proxy.endpoint = `http://127.0.0.1:${address.port}`;
    return proxy;
  }

  /** 让桥接代理与单次子进程操作共享取消和收尾边界。 */
  public static async with_server<T>(
    resolver: ProxyResolver,
    action: (proxy: LocalProxyServer) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const proxy = await LocalProxyServer.start(resolver);
    const on_abort = (): void => {
      void proxy.close().catch(() => undefined);
    };
    signal?.addEventListener("abort", on_abort, { once: true });
    try {
      signal?.throwIfAborted();
      const value = await action(proxy);
      signal?.throwIfAborted();
      return value;
    } finally {
      signal?.removeEventListener("abort", on_abort);
      await proxy.close();
    }
  }

  /** 端点只监听回环地址，并仅在所属子进程操作期间存活。 */
  public get url(): string {
    return this.endpoint;
  }

  /** 收尾期间才建立的连接也必须纳入当前执行并立即关闭。 */
  private track(socket: Duplex): void {
    this.sockets.add(socket);
    // 对端断开和取消都会重置连接，失败回执由所属请求负责，连接本身仍须收尾。
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.sockets.delete(socket));
    if (this.controller.signal.aborted) socket.destroy();
  }

  /** 建连期间也接受统一取消，避免握手失败留下未登记的套接字。 */
  private async connect(host: string, port: number, signal: AbortSignal): Promise<net.Socket> {
    const socket = net.createConnection({ host, port, signal });
    this.track(socket);
    await once(socket, "connect", { signal });
    return socket;
  }

  /** 收尾等待所有路由和握手完成，迟到连接仍归当前操作。 */
  private execute(operation: () => Promise<void>, failed: () => void): void {
    const pending = operation()
      .catch(failed)
      .finally(() => this.operations.delete(pending));
    this.operations.add(pending);
  }

  /** 先中断再排空，防止监听器关闭后仍有异步转发创建连接。 */
  public close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    this.closing = this.close_once();
    return this.closing;
  }

  /** 等已登记的连接与仍在建立连接的操作收尾。 */
  private async close_once(): Promise<void> {
    const reason = new Error("Local proxy closed.");
    this.controller.abort(reason);
    const dispatcher_closed = this.dispatcher.destroy(reason);
    const closed = new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
    const sockets_closed = [...this.sockets].map(
      (socket) =>
        new Promise<void>((resolve) => {
          socket.once("close", resolve);
          socket.destroy();
        }),
    );
    await Promise.all([closed, dispatcher_closed, ...sockets_closed, ...this.operations]);
  }
}
