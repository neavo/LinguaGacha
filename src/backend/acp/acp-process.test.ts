import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { start_acp_process, prepare_acp_dir } from "./acp-process";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  await rm(root, { recursive: true, force: true });
});

it("启动时只清扫跨开机遗留的会话轨迹", async () => {
  const data = path.join(root, "gemini", "antigravity-cli");
  const old = randomUUID(),
    active = randomUUID();
  vi.spyOn(os, "uptime").mockReturnValue(3 * 24 * 3600);
  await mkdir(path.join(data, "conversations"), { recursive: true });
  for (const id of [old, active]) {
    await mkdir(path.join(data, "brain", id), { recursive: true });
    await writeFile(path.join(data, "conversations", id + ".db"), "");
  }
  for (const target of [
    path.join(data, "brain", old),
    path.join(data, "conversations", old + ".db"),
  ])
    await utimes(target, 1, 1);
  const idle = new Date(Date.now() - 36 * 3600_000);
  await utimes(path.join(data, "brain", active), idle, idle);
  await prepare_acp_dir(root);
  expect(await readdir(path.join(data, "brain"))).toEqual([active]);
  expect(await readdir(path.join(data, "conversations"))).toEqual([active + ".db"]);
});

it("子进程读到 EOF 正常退出后，仅删除它登记的会话", async () => {
  const data = path.join(root, "gemini", "antigravity-cli");
  const own = randomUUID(),
    other = randomUUID();
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  let child: ReturnType<typeof actual.spawn> | undefined;
  vi.mocked(spawn).mockImplementation(() => {
    const started = actual.spawn(
      process.execPath,
      [
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); process.stdout.write('ready')",
      ],
      { stdio: "pipe", detached: process.platform !== "win32", windowsHide: true },
    );
    child = started;
    return started;
  });
  try {
    const report = vi.fn();
    const runtime = await start_acp_process(root, false, "", report);
    await once(runtime.child.stdout, "data");
    await mkdir(path.join(data, "conversations"), { recursive: true });
    for (const id of [own, other]) {
      await mkdir(path.join(data, "brain", id), { recursive: true });
      for (const suffix of [".db", ".db-wal", ".db-shm"])
        await writeFile(path.join(data, "conversations", id + suffix), "");
    }
    runtime.track_session(own);
    runtime.track_session("..");
    await Promise.all([runtime.close(), runtime.close()]);
    expect(child?.exitCode).toBe(0);
    expect(report).not.toHaveBeenCalled();
    expect(await readdir(path.join(data, "brain"))).toEqual([other]);
    expect((await readdir(path.join(data, "conversations"))).sort()).toEqual([
      other + ".db",
      other + ".db-shm",
      other + ".db-wal",
    ]);
  } finally {
    child?.kill();
  }
});
