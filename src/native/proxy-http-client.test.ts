import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { ProxyHttpClient } from "./proxy-http-client";
import { to_log_error } from "../shared/error/log-error";
import { listen } from "../test/proxy-test-support";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function client(
  resolveProxy = async (_url: string) => "DIRECT",
  redirects: "error" | "request" = "error",
) {
  const value = new ProxyHttpClient({ resolveProxy }, { redirects });
  cleanups.push(() => value.dispose());
  return value;
}

it("跳转按完整目标重新选路，默认禁止跳转，request 模式遵循 Request 与调用选项", async () => {
  const received: string[] = [];
  const end = await listen(
    createServer((req, res) => {
      received.push(`end:${req.url}`);
      res.end("finished");
    }),
    cleanups,
  );
  const proxy_b = await listen(
    createServer((req, res) => {
      received.push(`B:${req.url}`);
      res.writeHead(302, { location: `${end}/end` }).end();
    }),
    cleanups,
  );
  const proxy_a = await listen(
    createServer((req, res) => {
      received.push(`A:${req.url}`);
      res.writeHead(302, { location: "http://remote.invalid/b?step=2" }).end();
    }),
    cleanups,
  );
  const start = await listen(
    createServer((req, res) => {
      received.push(`start:${req.url}`);
      res.writeHead(302, { location: "http://remote.invalid/a?step=1" }).end();
    }),
    cleanups,
  );

  // 默认模式禁止跳转。
  await expect(client().fetch(`${start}/start`, { redirect: "follow" })).rejects.toThrow();

  // request 模式逐跳选路并支持 manual / error 覆盖。
  const resolveProxy = vi.fn(
    async (url: string) => `PROXY ${new URL(url.includes("/a?") ? proxy_a : proxy_b).host}`,
  );
  const transport = client(resolveProxy, "request");
  const manual = await transport.fetch(new Request(`${start}/start`, { redirect: "manual" }));
  expect(manual.status).toBe(302);
  await manual.text();
  await expect(transport.fetch(`${start}/start`, { redirect: "error" })).rejects.toThrow();

  received.length = 0;
  const response = await transport.fetch(`${start}/start`, { signal: AbortSignal.timeout(2000) });
  expect(await response.text()).toBe("finished");
  expect(response.url).toBe(`${end}/end`);
  expect(received).toEqual([
    "start:/start",
    "A:http://remote.invalid/a?step=1",
    "B:http://remote.invalid/b?step=2",
    "end:/end",
  ]);
});

it("全局 fetch 安装/恢复原子可控，dispose 取消未完成路由解析并阻断后续请求", async () => {
  const original_fetch = globalThis.fetch;
  const received = vi.fn();
  const proxy = await listen(
    createServer((req, res) => {
      received(req.url);
      res.end("late");
    }),
    cleanups,
  );
  const started = Promise.withResolvers<void>();
  const route = Promise.withResolvers<string>();
  const transport = client(async () => {
    started.resolve();
    return await route.promise;
  });

  transport.install_as_global_fetch();
  expect(globalThis.fetch).toBe(transport.fetch);
  expect(() => transport.install_as_global_fetch()).toThrow();

  const pending = transport.fetch("http://remote.invalid/late").then(
    () => "sent",
    () => "cancelled",
  );
  await started.promise;
  const closing = transport.dispose();
  expect(transport.dispose()).toBe(closing);
  await closing;
  expect(globalThis.fetch).toBe(original_fetch);

  route.resolve(`PROXY ${new URL(proxy).host}`);
  expect(await pending).toBe("cancelled");
  expect(received).not.toHaveBeenCalled();
  await expect(transport.fetch("http://remote.invalid")).rejects.toThrow();
});

it("解压 gzip 响应流保留状态与头，路由失败保留原始 cause 与日志链", async () => {
  const root = await listen(
    createServer((_req, res) => {
      res.writeHead(429, { "Retry-After": "90", "Content-Encoding": "gzip" });
      res.end(gzipSync("limited"));
    }),
    cleanups,
  );
  const res = await client().fetch(root);
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe("90");
  expect(await res.text()).toBe("limited");

  const cause = new Error("host resolver failed");
  const err = await client(async () => {
    throw cause;
  })
    .fetch("http://remote.invalid")
    .catch((e: unknown) => e);
  expect(err).toHaveProperty("cause", cause);
  expect(to_log_error(err)).toMatchObject({
    cause_chain: [expect.objectContaining({ message: cause.message })],
  });
});
