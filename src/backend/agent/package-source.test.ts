import { expect, it, vi } from "vitest";

import { AgentPackageSources } from "./package-source";

const TEST_IP = "203.0.113.1";
const IPIP = (location: string) => `当前 IP：${TEST_IP}  来自于：${location}\n`;
type Reply = string | Error | Response;

function create_sources(replies: Readonly<{ ipip: Reply; ipwho: Reply }>) {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const reply = target.includes("ipip") ? replies.ipip : replies.ipwho;
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : new Response(reply);
  });
  const log = vi.fn<(message: string) => void>();
  const sources = new AgentPackageSources({ log, fetch, t: (key) => `translated ${key}` });
  return { sources, fetch, log };
}

it("两路地区判定覆盖港澳台、单路失败、冲突回退镜像与非法代码，日志脱敏公网 IP", async () => {
  for (const [ipip, ipwho, expected] of [
    [IPIP("中国 香港"), JSON.stringify({ success: true, country_code: "HK" }), "official"],
    [new Error("timeout"), JSON.stringify({ success: true, country_code: "US" }), "official"],
    [IPIP("新加坡"), JSON.stringify({ success: false, message: "limit" }), "official"],
    [IPIP("日本 东京"), JSON.stringify({ success: true, country_code: "CN" }), "mirror"],
    [
      new Error("offline"),
      new Response(JSON.stringify({ success: true, country_code: "US" }), { status: 429 }),
      "mirror",
    ],
    ["blocked", JSON.stringify({ success: true, country_code: "XX" }), "mirror"],
    [IPIP("火星 基地"), "not json", "mirror"],
    ["blocked", '{"success":true,"country_code":"419"}', "mirror"],
  ] as const) {
    const { sources } = create_sources({ ipip, ipwho });
    await expect(sources.resolve(new AbortController().signal)).resolves.toBe(expected);
  }

  const { sources, log } = create_sources({
    ipip: IPIP("中国 湖北 武汉  电信"),
    ipwho: JSON.stringify({ success: true, country_code: "US", ip: TEST_IP }),
  });
  await expect(sources.resolve(new AbortController().signal)).resolves.toBe("mirror");
  expect(log).toHaveBeenCalledExactlyOnceWith(
    ["ipwho.is = Global", "myip.ipip.net = China", "translated app.log.package_source.mirror"].join(
      "\n",
    ),
  );
});

it("并发与后续调用共享一次查询，单边取消不影响其它脚本，关闭后拒绝查询", async () => {
  const { sources, fetch } = create_sources({
    ipip: IPIP("美国"),
    ipwho: JSON.stringify({ success: true, country_code: "US" }),
  });
  const pending = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => pending.promise);
  const controller = new AbortController();
  const stopped = new Error("stop");
  const cancelled = sources.resolve(controller.signal);
  const other = sources.resolve(new AbortController().signal);
  controller.abort(stopped);
  await expect(cancelled).rejects.toBe(stopped);
  pending.resolve(new Response(JSON.stringify({ success: true, country_code: "US" })));
  await expect(other).resolves.toBe("official");
  await expect(sources.resolve(new AbortController().signal)).resolves.toBe("official");
  expect(fetch).toHaveBeenCalledTimes(2);

  sources.close();
  await expect(sources.resolve(new AbortController().signal)).rejects.toThrow();
});
