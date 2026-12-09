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

/** 隔离 Electron 宿主，使用真实目录观察跨启动与跨日的设备身份。 */
function setup(dir: string, readLanguage: () => Promise<AppLanguage> = async () => "JA") {
  getPath.mockReturnValue(dir);
  fetch.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  const file = path.join(dir, "active-ping.json");
  return {
    file,
    create: () => create_desktop_active_ping({ version: "1.2.3", readLanguage }),
    state: () => JSON.parse(readFileSync(file, "utf8")),
  };
}

/** 解析并校验请求体为 JSON 字符串。 */
function parse_request_body(body: BodyInit | null | undefined): Record<string, unknown> {
  expect(typeof body).toBe("string");
  return JSON.parse(body as string) as Record<string, unknown>;
}

it("首次上报五个字段，同一东八区日跳过，跨日复用身份并读取最新语言", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  let current_language: AppLanguage = "JA";
  const read_language = vi.fn(async () => current_language);
  const env = setup(dir.path, read_language);
  const ping = env.create();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-03T15:59:59Z"));
    await ping.trigger("JA");
    const id = env.state().id;
    const [, request] = fetch.mock.calls[0]!;
    expect(request.method).toBe("POST");
    expect(parse_request_body(request.body)).toEqual({
      id,
      version: "1.2.3",
      platform: expect.any(String),
      arch: expect.any(String),
      language: "JA",
    });
    expect(read_language).not.toHaveBeenCalled();
    expect(env.state()).toEqual({ id, last_day: "2026-12-03" });

    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(1);

    current_language = "EN";
    vi.setSystemTime(new Date("2026-12-03T16:00:01Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(read_language).toHaveBeenCalledOnce();
    expect(parse_request_body(fetch.mock.calls[1]![1].body)).toMatchObject({
      id,
      language: "EN",
    });
    expect(env.state()).toEqual({ id, last_day: "2026-12-04" });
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

    // 冷却期内再次触发不发请求。
    vi.setSystemTime(new Date("2026-12-04T02:00:30Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(1);

    // 冷却过后补试第二次仍失败，当日封口不再重试。
    vi.setSystemTime(new Date("2026-12-04T02:01:00Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date("2026-12-04T03:00:00Z"));
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(env.state()).toEqual({ id, last_day: null });

    // 重启后的新实例仍可复用同一身份完成当日补报。
    await env.create().trigger();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(parse_request_body(fetch.mock.calls[2]![1].body).id).toBe(id);
    expect(env.state()).toEqual({ id, last_day: "2026-12-04" });
  } finally {
    vi.useRealTimers();
  }
});

it("损坏的身份重新生成，日期损坏保留原身份", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const env = setup(dir.path);
  for (const content of [
    "{",
    JSON.stringify({
      last_day: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10),
    }),
  ]) {
    writeFileSync(env.file, content);
    await env.create().trigger();
    expect(env.state().id).toBeTruthy();
  }
  const { id } = env.state();
  writeFileSync(env.file, JSON.stringify({ id, last_day: 1 }));
  await env.create().trigger();
  expect(env.state().id).toBe(id);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("销毁后跳过请求，非标准平台和架构使用 other", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const env = setup(dir.path);
  const ping = env.create();
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "freebsd" }, arch: { value: "riscv64" } }),
  );
  try {
    await ping.trigger();
    expect(parse_request_body(fetch.mock.calls[0]![1].body)).toMatchObject({
      platform: "other",
      arch: "other",
    });
    writeFileSync(env.file, "{}");
    ping.dispose();
    await ping.trigger();
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
