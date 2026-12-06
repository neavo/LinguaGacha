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
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("启动时只清扫跨开机遗留的会话轨迹", async () => {
  const data = path.join(root, "gemini", "antigravity-cli");
  const old = randomUUID(),
    active = randomUUID();
  vi.spyOn(os, "uptime").mockReturnValue(3 * 24 * 3600);
  await mkdir(path.join(data, "conversations"), { recursive: true });
  await mkdir(path.join(data, "annotations"), { recursive: true });
  for (const id of [old, active]) {
    await mkdir(path.join(data, "brain", id), { recursive: true });
    await writeFile(path.join(data, "conversations", id + ".db"), "");
    await writeFile(path.join(data, "annotations", id + ".pbtxt"), "");
  }
  await mkdir(path.join(data, "crashes"), { recursive: true });
  await mkdir(path.join(data, "log"), { recursive: true });
  await mkdir(path.join(root, "cwd", "stale-dir"), { recursive: true });
  await writeFile(path.join(data, "conversations", old + ".db-journal"), "");
  await writeFile(path.join(data, "crashes", "crash_old.log"), "");
  await writeFile(path.join(data, "log", "acp-worker-old.log"), "");
  await writeFile(path.join(data, "log", "acp-worker-active.log"), "");
  await writeFile(path.join(root, "cwd", ".git"), "");
  await writeFile(path.join(root, "cwd", "stale-file"), "");
  for (const target of [
    path.join(data, "brain", old),
    path.join(data, "conversations", old + ".db"),
    path.join(data, "conversations", old + ".db-journal"),
    path.join(data, "annotations", old + ".pbtxt"),
    path.join(data, "crashes", "crash_old.log"),
    path.join(data, "log", "acp-worker-old.log"),
    path.join(root, "cwd", ".git"),
    path.join(root, "cwd", "stale-file"),
    path.join(root, "cwd", "stale-dir"),
  ])
    await utimes(target, 1, 1);
  const idle = new Date(Date.now() - 36 * 3600_000);
  await utimes(path.join(data, "brain", active), idle, idle);
  await prepare_acp_dir(root);
  expect(await readdir(path.join(data, "brain"))).toEqual([active]);
  expect(await readdir(path.join(data, "conversations"))).toEqual([active + ".db"]);
  expect(await readdir(path.join(data, "annotations"))).toEqual([active + ".pbtxt"]);
  expect(await readdir(path.join(data, "crashes"))).toEqual([]);
  expect(await readdir(path.join(data, "log"))).toEqual(["acp-worker-active.log"]);
  expect(await readdir(path.join(root, "cwd"))).toEqual([".git"]);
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
    await mkdir(path.join(data, "annotations"), { recursive: true });
    for (const id of [own, other]) {
      await mkdir(path.join(data, "brain", id), { recursive: true });
      await writeFile(path.join(data, "annotations", id + ".pbtxt"), "");
      for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal"])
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
      other + ".db-journal",
      other + ".db-shm",
      other + ".db-wal",
    ]);
    expect(await readdir(path.join(data, "annotations"))).toEqual([other + ".pbtxt"]);
  } finally {
    child?.kill();
  }
});

it("禁用自动更新，并在 PATH 缺失时仅在标准安装路径存在时回退", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const home_key = process.platform === "win32" ? "LOCALAPPDATA" : "HOME";
  const fallback =
    process.platform === "win32"
      ? path.join(root, "agy", "bin", "agy.exe")
      : path.join(root, ".local", "bin", "agy");
  vi.stubEnv(home_key, root);
  vi.stubEnv("AgY_Cli_Disable_Auto_Update", "false");
  vi.mocked(spawn).mockImplementationOnce(() =>
    actual.spawn(path.join(root, "missing-agy"), [], { stdio: "pipe" }),
  );
  await expect(start_acp_process(root, false, "", vi.fn())).rejects.toMatchObject({
    code: "model.provider_failed",
    diagnostic_context: { reason: "acp_binary_not_found", retryable: false },
  });
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);

  await mkdir(path.dirname(fallback), { recursive: true });
  await writeFile(fallback, "");
  let running: ReturnType<typeof actual.spawn> | undefined;
  vi.mocked(spawn).mockImplementationOnce(() =>
    actual.spawn(path.join(root, "missing-agy"), [], { stdio: "pipe" }),
  );
  vi.mocked(spawn).mockImplementationOnce(() => {
    running = actual.spawn(
      process.execPath,
      ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"],
      { stdio: "pipe", windowsHide: true },
    );
    return running;
  });

  try {
    const runtime = await start_acp_process(root, false, "http://proxy.test", vi.fn());
    expect(
      vi
        .mocked(spawn)
        .mock.calls.slice(1)
        .map(([binary]) => binary),
    ).toEqual([process.platform === "win32" ? "agy.exe" : "agy", fallback]);
    expect(vi.mocked(spawn).mock.calls[2]?.[1]).not.toContain("--log-file");
    const env = vi.mocked(spawn).mock.calls[2]?.[2]?.env ?? {};
    expect(env["AGY_CLI_DISABLE_AUTO_UPDATE"]).toBe("true");
    expect(
      Object.keys(env).filter((key) => key.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE"),
    ).toEqual(["AGY_CLI_DISABLE_AUTO_UPDATE"]);
    await runtime.close();
  } finally {
    running?.kill();
  }
});
