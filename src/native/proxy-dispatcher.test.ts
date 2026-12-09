import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { ProxyAgent, fetch, Request } from "undici";
import { afterEach, expect, it, vi } from "vitest";
import { ProxyDispatcher } from "./proxy-dispatcher";
import { listen } from "../test/proxy-test-support";
import type { ProxyResolver } from "./proxy-route";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function dispatcher(resolveProxy: ProxyResolver["resolveProxy"] = async () => "DIRECT") {
  const value = new ProxyDispatcher({ resolveProxy });
  cleanups.push(() => value.destroy());
  return value;
}

it("逐次查询完整路径、复用同路由代理池，代理断连不回退 DIRECT", async () => {
  const received: string[] = [];
  const root = await listen(
    createServer((req, res) => {
      received.push(req.url!);
      res.end("proxied");
    }),
    cleanups,
  );
  const resolveProxy = vi.fn(async () => `PROXY ${new URL(root).host}`);
  const transport = dispatcher(resolveProxy);
  const dispatch = vi.spyOn(ProxyAgent.prototype, "dispatch");

  for (const p of ["//other.invalid/path?q=1", "/next?q=2"]) {
    expect(await (await fetch(`http://remote.invalid${p}`, { dispatcher: transport })).text()).toBe(
      "proxied",
    );
  }
  expect(received).toEqual([
    "http://remote.invalid//other.invalid/path?q=1",
    "http://remote.invalid/next?q=2",
  ]);
  expect(dispatch.mock.instances[0]).toBe(dispatch.mock.instances[1]);

  const broken = await listen(
    createServer((_req, res) => res.destroy(new Error("proxy disconnected"))),
    cleanups,
  );
  const fail_transport = dispatcher(async () => `PROXY ${new URL(broken).host}; DIRECT`);
  const err = await fetch("http://remote.invalid/", { dispatcher: fail_transport }).catch(
    (e: unknown) => e,
  );
  expect(err).toMatchObject({ cause: { code: "UND_ERR_SOCKET" } });
});

it.each(["resolve", "reject"] as const)(
  "解析器忽略取消后迟到 %s，只结算一次且不建代理池",
  async (outcome) => {
    const started = Promise.withResolvers<void>();
    const route = Promise.withResolvers<string>();
    let signal: AbortSignal | undefined;
    const transport = dispatcher(async (_url, waiting) => {
      signal = waiting;
      started.resolve();
      return await route.promise;
    });
    const dispatch = vi.spyOn(ProxyAgent.prototype, "dispatch");
    const abort = new AbortController();
    const reason = new Error("caller cancelled");
    const pending = fetch(new Request("http://remote.invalid/pending", { signal: abort.signal }), {
      dispatcher: transport,
    });
    const rejected = expect(pending).rejects.toBe(reason);
    await started.promise;
    abort.abort(reason);
    await rejected;
    expect(signal?.aborted).toBe(true);
    if (outcome === "resolve") route.resolve("PROXY 127.0.0.1:1");
    else route.reject(new Error("late failure"));
    await route.promise.catch(() => undefined);
    await transport.close();
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it("close 等待响应流结束并拒绝新派发，close/destroy 均中止未完成路由解析", async () => {
  // 1) 有序关闭等待响应流结束并拒绝后续请求。
  const tail = Promise.withResolvers<void>();
  const root = await listen(
    createServer((_req, res) => {
      res.write("head");
      void tail.promise.then(() => res.end("tail"));
    }),
    cleanups,
  );
  const t1 = dispatcher();
  const response = await fetch(root, { dispatcher: t1 });
  let closed = false;
  const closing = t1.close().then(() => {
    closed = true;
  });
  await expect(fetch(root, { dispatcher: t1 })).rejects.toThrow();
  expect(closed).toBe(false);
  tail.resolve();
  expect(await response.text()).toBe("headtail");
  await closing;
  expect(closed).toBe(true);

  // 2) close/destroy 中止未完成解析，迟到路由与新请求均不建池。
  for (const op of ["close", "destroy"] as const) {
    const started = Promise.withResolvers<void>();
    const route = Promise.withResolvers<string>();
    const resolveProxy = vi.fn(async (_url: string, _sig?: AbortSignal) => {
      started.resolve();
      return await route.promise;
    });
    const t2 = dispatcher(resolveProxy);
    const pending = fetch("http://remote.invalid/pending", { dispatcher: t2 });
    const rejected = expect(pending).rejects.toMatchObject({
      cause: { code: op === "close" ? "UND_ERR_CLOSED" : "UND_ERR_DESTROYED" },
    });
    await started.promise;
    const op_p = t2[op]();
    expect(t2[op]()).toBe(op_p);
    await op_p;
    await rejected;
    expect(resolveProxy.mock.calls[0]![1]?.aborted).toBe(true);
    route.resolve("PROXY 127.0.0.1:1");
    await route.promise;
    await expect(fetch("http://remote.invalid/new", { dispatcher: t2 })).rejects.toThrow();
  }
});

it("直连与 HTTP 代理的 TLS 握手只宣告 HTTP/1.1，不协商 HTTP/2", async () => {
  const alpn_http11 = Buffer.from("\x08http/1.1", "ascii");
  const alpn_h2 = Buffer.from("\x02h2", "ascii");
  const capture_hello = async (connect_tunnel: boolean): Promise<Buffer> => {
    const hello = Promise.withResolvers<Buffer>();
    const server = createTcpServer((socket) => {
      let buf = Buffer.alloc(0);
      let tunneled = !connect_tunnel;
      socket.on("data", (chunk) => {
        const data = Buffer.from(chunk);
        if (tunneled) {
          hello.resolve(data);
          socket.destroy();
          return;
        }
        buf = Buffer.concat([buf, data]);
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) return;
        tunneled = true;
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const trailing = buf.subarray(end + 4);
        if (trailing.byteLength > 0) {
          hello.resolve(trailing);
          socket.destroy();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    const transport = dispatcher(async () =>
      connect_tunnel ? `PROXY 127.0.0.1:${port}` : "DIRECT",
    );
    await fetch(connect_tunnel ? "https://remote.invalid/" : `https://127.0.0.1:${port}/`, {
      dispatcher: transport,
    }).catch(() => undefined);
    return await hello.promise;
  };

  for (const connect_tunnel of [false, true]) {
    const bytes = await capture_hello(connect_tunnel);
    expect(bytes.includes(alpn_http11)).toBe(true);
    expect(bytes.includes(alpn_h2)).toBe(false);
  }
});
