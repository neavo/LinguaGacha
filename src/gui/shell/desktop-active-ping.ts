import { app, session } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { AppLanguage } from "../../domain/app-language";

const ACTIVE_PING_URL = "https://lg-metrics.neavo.me/ping";
const ACTIVE_PING_TIMEOUT_MS = 8_000;
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000; // 与服务端 lg-metrics 东八区日活口径一致
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PLATFORMS = new Set(["win32", "darwin", "linux"]);
const ARCHES = new Set(["x64", "arm64", "ia32"]);

type ActivePingOptions = {
  version: string;
  readLanguage: () => Promise<AppLanguage>;
  signal: AbortSignal;
};

/** 旧记录缺少有效日期时仍可复用设备身份；严格相等即可完成东八区按日判重。 */
async function read_state(file: string): Promise<{ id: string; last_day?: unknown } | null> {
  try {
    const state: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (
      typeof state === "object" &&
      state !== null &&
      "id" in state &&
      typeof state.id === "string" &&
      UUID_V4.test(state.id)
    ) {
      return {
        id: state.id,
        last_day: "last_day" in state ? state.last_day : undefined,
      };
    }
  } catch (error) {
    // 缺失或损坏的状态可以重建；暂时无法读取时保留原文件。
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;
  }
  return null;
}

/** 主窗口打开后后台执行，所有统计相关的 I/O 失败都留到下次启动处理。 */
export async function send_desktop_active_ping(options: ActivePingOptions): Promise<void> {
  if (options.signal.aborted) return;
  try {
    const file = path.join(app.getPath("userData"), "active-ping.json");
    const today = new Date(Date.now() + UTC8_OFFSET_MS).toISOString().slice(0, 10);
    let state = await read_state(file);
    if (state?.last_day === today) return;
    if (!state) {
      // 请求可能已经入库但响应丢失，先保存身份让下次启动仍能按同一个 ID 去重。
      state = { id: randomUUID(), last_day: null };
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(state));
    }
    const language = await options.readLanguage();
    options.signal.throwIfAborted();
    const response = await session.defaultSession.fetch(ACTIVE_PING_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: state.id,
        version: options.version,
        platform: PLATFORMS.has(process.platform) ? process.platform : "other",
        arch: ARCHES.has(process.arch) ? process.arch : "other",
        language,
      }),
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(ACTIVE_PING_TIMEOUT_MS)]),
    });
    if (response.ok) await fs.writeFile(file, JSON.stringify({ id: state.id, last_day: today }));
  } catch {
    // 统计失败不影响窗口和退出，下次启动可用原身份补报。
  }
}
