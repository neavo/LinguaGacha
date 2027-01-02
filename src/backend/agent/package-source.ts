const PROBE_TIMEOUT_MS = 5_000; // 单次探活竞速共享时限，避免挂起链路长时间阻塞命令。

/** npm 与 uv 自动默认源的选择，具体地址由各自入口持有。 */
export type PackageSource = "official" | "mirror";

/** 对单路候选源发轻量探活请求，仅将 HTTP 2xx 视为可用。 */
async function probe_source(
  source: PackageSource,
  url: string,
  method: "HEAD" | "GET",
  signal: AbortSignal,
): Promise<PackageSource> {
  const response = await fetch(url, { method, signal });
  // 探活只判定状态码；立即取消未消费响应体以归还连接池槽位，连接已断开时的取消失败无害。
  void response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error(`Probe failed with HTTP ${response.status}`);
  return source;
}

/**
 * 在工作区根脚本内对官方源与镜像源并发探活，返回首个 HTTP 2xx 胜出方；
 * 不做跨运行缓存以使运行中切换代理即时生效，双路均失败或超时时回退 `official`。
 */
export async function select_package_source(
  urls: Readonly<Record<PackageSource, string>>,
  method: "HEAD" | "GET",
): Promise<PackageSource> {
  const controller = new AbortController(); // 任一源胜出、收尾或超时时中止其余在途请求。
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    return await Promise.any([
      probe_source("official", urls.official, method, controller.signal),
      probe_source("mirror", urls.mirror, method, controller.signal),
    ]);
  } catch {
    // 离线、代理关闭或两路均返回非 2xx 时统一回退官方源，交由原生命令报告真实错误。
    return "official";
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
