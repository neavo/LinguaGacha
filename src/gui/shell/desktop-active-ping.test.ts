import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { send_desktop_active_ping } from "./desktop-active-ping";

const { getPath, fetch } = vi.hoisted(() => ({
  getPath: vi.fn<() => string>(),
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
}));
vi.mock("electron", () => ({ app: { getPath }, session: { defaultSession: { fetch } } }));

/** 隔离 Electron 宿主，使用真实目录观察跨启动的设备身份。 */
function setup(dir: string) {
  getPath.mockReturnValue(dir);
  fetch.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  const controller = new AbortController();
  const file = path.join(dir, "active-ping.json");
  return {
    controller,
    file,
    state: () => JSON.parse(readFileSync(file, "utf8")),
    send: () =>
      send_desktop_active_ping({
        version: "1.2.3",
        readLanguage: async () => "JA",
        signal: controller.signal,
      }),
  };
}

it("首次上报五个字段，同一东八区日跳过，跨日复用身份", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const ping = setup(dir.path);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-03T15:59:59Z"));
    await ping.send();
    const id = ping.state().id;
    const [, request] = fetch.mock.calls[0]!;
    expect(request.method).toBe("POST");
    expect(JSON.parse(String(request.body))).toEqual({
      id,
      version: "1.2.3",
      platform: expect.any(String),
      arch: expect.any(String),
      language: "JA",
    });
    expect(ping.state()).toEqual({ id, last_day: "2026-12-03" });
    await ping.send();
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-03T16:00:01Z"));
    await ping.send();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(ping.state()).toEqual({ id, last_day: "2026-12-04" });
  } finally {
    vi.useRealTimers();
  }
});

it("失败后保留身份，下次启动可补报", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const ping = setup(dir.path);
  fetch
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 500 }));
  await ping.send();
  const { id } = ping.state();
  await ping.send();
  expect(ping.state()).toEqual({ id, last_day: null });
  await ping.send();
  expect(JSON.parse(String(fetch.mock.calls[2]![1].body)).id).toBe(id);
  expect(ping.state().last_day).toBeTruthy();
});

it("损坏的身份重新生成，日期损坏保留原身份", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const ping = setup(dir.path);
  for (const content of [
    "{",
    JSON.stringify({ last_day: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10) }),
  ]) {
    writeFileSync(ping.file, content);
    await ping.send();
    expect(ping.state().id).toBeTruthy();
  }
  const { id } = ping.state();
  writeFileSync(ping.file, JSON.stringify({ id, last_day: 1 }));
  await ping.send();
  expect(ping.state().id).toBe(id);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("退出后跳过请求，非标准平台和架构使用 other", async () => {
  using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-ping-"));
  const ping = setup(dir.path);
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "freebsd" }, arch: { value: "riscv64" } }),
  );
  try {
    await ping.send();
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toMatchObject({
      platform: "other",
      arch: "other",
    });
    writeFileSync(ping.file, "{}");
    ping.controller.abort();
    await ping.send();
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
