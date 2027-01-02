import { afterEach, expect, it, vi } from "vitest";

import { select_package_source } from "./package-source";

const PROBE_URLS = Object.freeze({
  official: "https://official.example/probe",
  mirror: "https://mirror.example/probe",
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** 构造带未消费响应体的 Response，便于断言连接池槽位释放。 */
function create_response(status: number, body = "{}") {
  const response = new Response(body, { status });
  const cancel = vi.spyOn(response.body!, "cancel");
  return { response, cancel };
}

it("最快返回 HTTP 2xx 的源胜出，并立即中止慢路与释放响应体", async () => {
  const signals = new Map<string, AbortSignal>();
  const slow = Promise.withResolvers<Response>();
  const fast = create_response(200);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe("GET");
      signals.set(url, init!.signal!);
      return url === PROBE_URLS.mirror ? fast.response : slow.promise;
    }),
  );

  await expect(select_package_source(PROBE_URLS, "GET")).resolves.toBe("mirror");
  expect(signals.get(PROBE_URLS.official)?.aborted).toBe(true);
  expect(fast.cancel).toHaveBeenCalledOnce();

  // 官方源更快时同样立即胜出并中止慢路镜像探活。
  signals.clear();
  const slow_mirror = Promise.withResolvers<Response>();
  const fast_official = create_response(200);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe("HEAD");
      signals.set(url, init!.signal!);
      return url === PROBE_URLS.official ? fast_official.response : slow_mirror.promise;
    }),
  );

  await expect(select_package_source(PROBE_URLS, "HEAD")).resolves.toBe("official");
  expect(signals.get(PROBE_URLS.mirror)?.aborted).toBe(true);
  expect(fast_official.cancel).toHaveBeenCalledOnce();
});

it("单边 403 或网络异常时采用另一路 2xx 源，并释放非 2xx 响应体", async () => {
  const forbidden = create_response(403, "blocked");
  const mirror_ok = create_response(200);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === PROBE_URLS.official ? forbidden.response : mirror_ok.response,
    ),
  );
  await expect(select_package_source(PROBE_URLS, "HEAD")).resolves.toBe("mirror");
  expect(forbidden.cancel).toHaveBeenCalledOnce();
  expect(mirror_ok.cancel).toHaveBeenCalledOnce();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === PROBE_URLS.mirror) throw new TypeError("fetch failed");
      return new Response(null, { status: 204 });
    }),
  );
  await expect(select_package_source(PROBE_URLS, "GET")).resolves.toBe("official");
});

it("双路均失败或超时时回退 official 并中止在途请求", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === PROBE_URLS.official) throw new Error("network down");
      return new Response("forbidden", { status: 403 });
    }),
  );
  await expect(select_package_source(PROBE_URLS, "GET")).resolves.toBe("official");

  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init!.signal!;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    ),
  );
  const pending = select_package_source(PROBE_URLS, "HEAD");
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(pending).resolves.toBe("official");
  expect(signals).toHaveLength(2);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});
