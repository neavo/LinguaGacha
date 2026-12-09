import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import type { AppLanguage } from "../../domain/app-language";
import { create_desktop_active_ping } from "./desktop-active-ping";

const { getPath, fetch } = vi.hoisted(() => ({
  getPath: vi.fn<() => string>(),
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
}));
vi.mock("electron", () => ({ app: { getPath }, session: { defaultSession: { fetch } } }));

function setup(dir: string, readLanguage: () => Promise<AppLanguage> = async () => "JA") {
  getPath.mockReturnValue(dir);
  fetch.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  const file = path.join(dir, "active-ping.json");
  return {
    file,
    create: () => create_desktop_active_ping({ version: "1.2.3", readLanguage }),
    state: () =>
      JSON.parse(readFileSync(file, "utf8")) as { id?: string; last_day?: string | null },
  };
}

function parse_body(body: BodyInit | null | undefined): Record<string, unknown> {
  return JSON.parse(body as string) as Record<string, unknown>;
}

it("同东八区日跳过、跨日复用身份刷新语言，并处理损坏状态与销毁门禁", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  let lang: AppLanguage = "JA";
  const read_language = vi.fn(async () => lang);
  const env = setup(dir.path, read_language);
  const ping = env.create();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-03T15:59:59Z"));
    await ping.trigger("JA");
    const { id } = env.state();
    expect(parse_body(fetch.mock.calls[0]![1].body)).toEqual({
      id,
      version: "1.2.3",
      platform: expect.any(String),
      arch: expect.any(String),
      language: "JA",
    });
    expect(read_language).not.toHaveBeenCalled();

    // 同日跳过，跨东八区零点补报并读取最新语言。
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(1);
    lang = "EN";
    vi.setSystemTime(new Date("2026-12-03T16:00:01Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(parse_body(fetch.mock.calls[1]![1].body)).toMatchObject({ id, language: "EN" });
    expect(env.state()).toEqual({ id, last_day: "2026-12-04" });

    // 损坏日期保留原身份，损坏 JSON 重新生成，销毁后不再发送。
    writeFileSync(env.file, JSON.stringify({ id, last_day: 1 }));
    await env.create().trigger();
    expect(env.state().id).toBe(id);

    writeFileSync(env.file, "{");
    await env.create().trigger();
    expect(env.state().id).toBeTruthy();

    const before_dispose = fetch.mock.calls.length;
    writeFileSync(env.file, "{}");
    ping.dispose();
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(before_dispose);
  } finally {
    vi.useRealTimers();
  }
});

it("失败后遵守冷却与单日上限，重启后复用原身份补报", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const env = setup(dir.path);
  const ping = env.create();
  fetch
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-04T02:00:00Z"));
    await ping.trigger();
    const { id } = env.state();
    expect(env.state()).toEqual({ id, last_day: null });

    vi.setSystemTime(new Date("2026-12-04T02:00:30Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-12-04T02:01:00Z"));
    await ping.trigger();
    vi.setSystemTime(new Date("2026-12-04T03:00:00Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(2);

    await env.create().trigger();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(parse_body(fetch.mock.calls[2]![1].body).id).toBe(id);
    expect(env.state()).toEqual({ id, last_day: "2026-12-04" });
  } finally {
    vi.useRealTimers();
  }
});
