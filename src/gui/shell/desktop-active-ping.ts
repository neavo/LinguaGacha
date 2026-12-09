import { app, session } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { AppLanguage } from "../../domain/app-language";

const ACTIVE_PING_URL = "https://lg-metrics.neavo.me/ping"; // 桌面端日活上报入口
const ACTIVE_PING_TIMEOUT_MS = 12_000; // 单次请求超时，退出时立即取消不阻塞关闭
const MAX_ATTEMPTS_PER_DAY = 2; // 不设后台轮询，同进程同日仅允许用户交互时有限补试一次
const RETRY_COOLDOWN_MS = 60_000; // 失败后的最小冷却间隔，避免连续聚焦短时间重复发包
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000; // 与服务端 lg-metrics 东八区日活口径一致
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu; // 与服务端 client_id 校验一致
const PLATFORMS = new Set(["win32", "darwin", "linux"]); // 与服务端 platform 白名单一致，其余归为 other
const ARCHES = new Set(["x64", "arm64", "ia32"]); // 与服务端 arch 白名单一致，其余归为 other

type ActivePingOptions = {
  version: string;
  readLanguage: () => Promise<AppLanguage>;
};

export type DesktopActivePing = {
  trigger: (language?: AppLanguage) => Promise<void>;
  dispose: () => void;
};

/** 按东八区口径计算 YYYY-MM-DD 日期，用于本地判重和单日配额重置。 */
function current_utc8_day(now_ms: number): string {
  return new Date(now_ms + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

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

/** 管理桌面端按日活跃上报：仅由启动和窗口聚焦被动触发，无定时轮询，同日最多尝试两次。 */
export function create_desktop_active_ping(options: ActivePingOptions): DesktopActivePing {
  const controller = new AbortController(); // 应用退出时取消在途上报
  let in_flight = false; // 防止并发聚焦同时发起重复请求
  let budget = { day: "", count: 0, retry_after: 0 }; // 单进程按日配额与失败冷却；成功或磁盘命中今日即打满配额

  /** 在未达当日配额且超过冷却期时执行一次上报；`language` 用于启动期复用已读语言。 */
  async function trigger(language?: AppLanguage): Promise<void> {
    if (controller.signal.aborted || in_flight) return;
    const now_ms = Date.now();
    const today = current_utc8_day(now_ms);
    if (
      budget.day === today &&
      (budget.count >= MAX_ATTEMPTS_PER_DAY || now_ms < budget.retry_after)
    ) {
      return;
    }

    if (budget.day !== today) budget = { day: today, count: 0, retry_after: 0 };
    budget.count += 1;
    in_flight = true;

    try {
      const file = path.join(app.getPath("userData"), "active-ping.json");
      let state = await read_state(file);
      if (state?.last_day === today) {
        budget.count = MAX_ATTEMPTS_PER_DAY;
        return;
      }
      if (!state) {
        // 请求可能已经入库但响应丢失，先保存身份让下次启动仍能按同一个 ID 去重。
        state = { id: randomUUID(), last_day: null };
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(state));
      }
      const current_language = language ?? (await options.readLanguage());
      controller.signal.throwIfAborted();
      const response = await session.defaultSession.fetch(ACTIVE_PING_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: state.id,
          version: options.version,
          platform: PLATFORMS.has(process.platform) ? process.platform : "other",
          arch: ARCHES.has(process.arch) ? process.arch : "other",
          language: current_language,
        }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(ACTIVE_PING_TIMEOUT_MS)]),
      });
      if (response.ok) {
        budget.count = MAX_ATTEMPTS_PER_DAY;
        await fs.writeFile(file, JSON.stringify({ id: state.id, last_day: today }));
        return;
      }
      budget.retry_after = Date.now() + RETRY_COOLDOWN_MS;
    } catch {
      // 统计失败不影响窗口和退出，待冷却后再次交互或下次启动用原身份补报。
      budget.retry_after = Date.now() + RETRY_COOLDOWN_MS;
    } finally {
      in_flight = false;
    }
  }

  return {
    trigger,
    dispose: () => controller.abort(),
  };
}
