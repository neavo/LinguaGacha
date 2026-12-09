import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { apply_local_proxy_env, LocalProxyServer } from "./local-proxy";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as net.AddressInfo).port;
}

async function start_proxy(resolveProxy: (url: string, signal?: AbortSignal) => Promise<string>) {
  const value = await LocalProxyServer.start({ resolveProxy });
  cleanups.push(() => value.close());
  return value;
}

function send_http(proxy: LocalProxyServer, target: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      proxy.url,
      { path: target, headers: { authorization: "Bearer target" } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function open_tunnel(proxy: LocalProxyServer, target: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const req = http.request(proxy.url, { method: "CONNECT", path: target });
    req.once("error", reject);
    req.once("connect", (res, socket) =>
      res.statusCode === 200 ? resolve(socket) : reject(new Error(`CONNECT ${res.statusCode}`)),
    );
    req.end();
  });
}

it("清理宿主代理环境变量注入本机桥，作用域代理支持取消与并发关闭", async () => {
  expect(
    apply_local_proxy_env(
      {
        PATH: "bin",
        HTTP_PROXY: "http://old",
        https_proxy: "http://old",
        All_Proxy: "socks://old",
        NO_PROXY: "localhost",
      },
      "http://local",
    ),
  ).toEqual({
    PATH: "bin",
    HTTP_PROXY: "http://local",
    http_proxy: "http://local",
    HTTPS_PROXY: "http://local",
    https_proxy: "http://local",
  });

  const local = await LocalProxyServer.start({ resolveProxy: async () => "DIRECT" });
  await Promise.all([local.close(), local.close()]);

  const ctrl = new AbortController();
  const reason = new Error("cancel operation");
  const running = LocalProxyServer.with_server(
    { resolveProxy: async () => "DIRECT" },
    () =>
      new Promise<never>((_res, rej) =>
        ctrl.signal.addEventListener("abort", () => rej(ctrl.signal.reason), { once: true }),
      ),
    ctrl.signal,
  );
  ctrl.abort(reason);
  await expect(running).rejects.toBe(reason);
});

it("HTTP 转发与 CONNECT 支持上游认证、回环直连、关闭回收，且选路失败不直连", async () => {
  const received: http.IncomingMessage[] = [];
  const echo_port = await listen(net.createServer((s) => s.pipe(s)));
  let connect_auth: string | undefined;
  const upstream = http.createServer((req, res) => {
    received.push(req);
    res.end("proxied");
  });
  upstream.on("connect", (req, socket, head) => {
    connect_auth = req.headers["proxy-authorization"];
    const target = net.createConnection({ host: "127.0.0.1", port: echo_port }, () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      if (head.length) target.write(head);
      socket.pipe(target).pipe(socket);
    });
    target.on("error", () => socket.destroy());
    socket.once("close", () => target.destroy());
  });
  const port = await listen(upstream);
  const auth = `Basic ${Buffer.from("user:secret").toString("base64")}`;

  const local = await LocalProxyServer.start({
    resolveProxy: async () => `PROXY user:secret@127.0.0.1:${port}`,
  });
  try {
    expect(await send_http(local, "http://npm.example/pkg")).toEqual({
      status: 200,
      body: "proxied",
    });
    expect(received[0]!.headers["proxy-authorization"]).toBe(auth);
    expect(received[0]!.headers.authorization).toBe("Bearer target");

    const socket = await open_tunnel(local, "npm.example:443");
    const data = once(socket, "data");
    socket.write("tunnel");
    expect(String((await data)[0])).toBe("tunnel");
    expect(connect_auth).toBe(auth);
    const closed = once(socket, "close");
    socket.on("error", () => {});
    await local.close();
    await closed;
  } catch (e) {
    await local.close();
    throw e;
  }

  // 回环直连不查选路；非回环选路失败返回 502 不直连。
  const fail_local = await start_proxy(async () => {
    throw new Error("route unavailable");
  });
  expect((await send_http(fail_local, "http://npm.example/pkg")).status).toBe(502);
  const direct_sock = await open_tunnel(fail_local, `127.0.0.1:${echo_port}`);
  const echo = once(direct_sock, "data");
  direct_sock.write("hello");
  expect(String((await echo)[0])).toBe("hello");
  direct_sock.destroy();
});

it("CONNECT 握手超时关闭悬挂连接但保留活跃隧道，客户端提前断开中止选路等待", async () => {
  const stalled = Promise.withResolvers<Duplex>();
  const upstream = http.createServer();
  upstream.on("connect", (req, socket) => {
    if (req.url === "stalled.example:443") {
      stalled.resolve(socket);
      socket.once("end", () => socket.end());
      socket.resume();
      return;
    }
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    socket.pipe(socket);
  });
  const port = await listen(upstream);
  const local = await start_proxy(async () => `PROXY 127.0.0.1:${port}`);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const failed = expect(open_tunnel(local, "stalled.example:443")).rejects.toThrow();
  const closed = once(await stalled.promise, "close");
  const active = await open_tunnel(local, "ready.example:443");
  await vi.runOnlyPendingTimersAsync();
  await Promise.all([failed, closed]);
  vi.useRealTimers();

  const reply = once(active, "data");
  active.write("alive");
  expect(String((await reply)[0])).toBe("alive");
  active.destroy();

  // 客户端在选路期间断开时立即中止 resolveProxy 的 AbortSignal。
  const started = Promise.withResolvers<void>();
  let route_signal: AbortSignal | undefined;
  const abort_local = await start_proxy(async (_url, signal) => {
    route_signal = signal;
    started.resolve();
    return await new Promise<string>((_res, rej) =>
      signal?.addEventListener("abort", () => rej(signal.reason), { once: true }),
    );
  });
  const req = http.request(abort_local.url, { method: "CONNECT", path: "example.invalid:443" });
  req.on("error", () => {});
  req.end();
  await started.promise;
  req.destroy();
  await vi.waitFor(() => expect(route_signal?.aborted).toBe(true));
});

it("SOCKS5 上游完成 CONNECT 隧道传输", async () => {
  const destinations: string[] = [];
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    socket.on("data", (chunk) => {
      if (stage === 2) {
        socket.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      if (stage === 0) {
        if (buf.length < 2 || buf.length < buf[1]! + 2) return;
        buf = buf.subarray(buf[1]! + 2);
        stage = 1;
        socket.write(Buffer.from([5, 0]));
      }
      if (buf.length < 5 || buf.length < buf[4]! + 7) return;
      destinations.push(buf.subarray(5, 5 + buf[4]!).toString());
      stage = 2;
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
    });
  });
  const port = await listen(server);
  const local = await start_proxy(async () => `SOCKS5 127.0.0.1:${port}`);
  const socket = await open_tunnel(local, "npm.example:443");
  const reply = once(socket, "data");
  socket.write("socks upstream");
  expect(String((await reply)[0])).toBe("socks upstream");
  expect(destinations).toEqual(["npm.example"]);
  socket.destroy();
});
