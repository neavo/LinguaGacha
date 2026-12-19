import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { prepare_acp_dir, start_acp_process } from "./acp-process";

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

it("启动只清扫跨开机遗留轨迹与孤儿隔离目录，子进程退出仅清理自身所有物", async () => {
  const data = path.join(root, "gemini", "antigravity-cli");
  const isolated_root = path.join(root, "isolated");
  const old = randomUUID();
  const active = randomUUID();
  const other = randomUUID();
  vi.spyOn(os, "uptime").mockReturnValue(3 * 24 * 3600);

  for (const sub of ["conversations", "annotations", "crashes", "log"]) {
    await mkdir(path.join(data, sub), { recursive: true });
  }
  await mkdir(path.join(root, "cwd", "stale-dir"), { recursive: true });
  await mkdir(path.join(isolated_root, "proc-stale"), { recursive: true });
  await mkdir(path.join(isolated_root, "proc-active"), { recursive: true });
  for (const id of [old, active]) {
    await mkdir(path.join(data, "brain", id), { recursive: true });
    await writeFile(path.join(data, "conversations", `${id}.db`), "");
    await writeFile(path.join(data, "annotations", `${id}.pbtxt`), "");
  }
  await writeFile(path.join(data, "conversations", `${old}.db-journal`), "");
  await writeFile(path.join(data, "crashes", "crash_old.log"), "");
  await writeFile(path.join(data, "log", "acp-worker-old.log"), "");
  await writeFile(path.join(data, "log", "acp-worker-active.log"), "");
  await writeFile(path.join(root, "cwd", ".git"), "");
  await writeFile(path.join(root, "cwd", "stale-file"), "");

  for (const target of [
    path.join(data, "brain", old),
    path.join(data, "conversations", `${old}.db`),
    path.join(data, "conversations", `${old}.db-journal`),
    path.join(data, "annotations", `${old}.pbtxt`),
    path.join(data, "crashes", "crash_old.log"),
    path.join(data, "log", "acp-worker-old.log"),
    path.join(root, "cwd", ".git"),
    path.join(root, "cwd", "stale-file"),
    path.join(root, "cwd", "stale-dir"),
    path.join(isolated_root, "proc-stale"),
  ]) {
    await utimes(target, 1, 1);
  }
  const idle = new Date(Date.now() - 36 * 3600_000);
  await utimes(path.join(data, "brain", active), idle, idle);
  await utimes(path.join(isolated_root, "proc-active"), idle, idle);

  await prepare_acp_dir(root);
  expect(await readdir(path.join(data, "brain"))).toEqual([active]);
  expect(await readdir(path.join(data, "conversations"))).toEqual([`${active}.db`]);
  expect(await readdir(path.join(data, "crashes"))).toEqual([]);
  expect(await readdir(path.join(data, "log"))).toEqual(["acp-worker-active.log"]);
  expect(await readdir(path.join(root, "cwd"))).toEqual([".git"]);
  expect(await readdir(isolated_root)).toEqual(["proc-active"]);
  expect(await readdir(path.join(root, "gemini", "config"))).not.toContain("mcp_config.json");

  // 子进程 EOF 正常退出后仅清自身登记会话，忽略越界名
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  let child: ReturnType<typeof actual.spawn> | undefined;
  vi.mocked(spawn).mockImplementation(() => {
    child = actual.spawn(
      process.execPath,
      [
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); process.stdout.write('ready')",
      ],
      { stdio: "pipe", detached: process.platform !== "win32", windowsHide: true },
    );
    return child;
  });
  try {
    const report = vi.fn();
    const runtime = await start_acp_process(root, "", report);
    await once(runtime.child.stdout, "data");
    await mkdir(path.join(data, "brain", other), { recursive: true });
    await writeFile(path.join(data, "annotations", `${other}.pbtxt`), "");
    for (const s of [".db", ".db-wal", ".db-shm", ".db-journal"]) {
      await writeFile(path.join(data, "conversations", `${active}${s}`), "");
      await writeFile(path.join(data, "conversations", `${other}${s}`), "");
    }
    runtime.track_session(active);
    runtime.track_session("..");
    await Promise.all([runtime.close(), runtime.close()]);
    expect(child?.exitCode).toBe(0);
    expect(report).not.toHaveBeenCalled();
    expect(await readdir(path.join(data, "brain"))).toEqual([other]);
    expect(await readdir(path.join(data, "annotations"))).toEqual([`${other}.pbtxt`]);
  } finally {
    child?.kill();
  }
});

it("两个独占进程只能读取各自的配置，关闭一个不会清除另一个", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(spawn).mockImplementation(() =>
    actual.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: "pipe",
      detached: process.platform !== "win32",
      windowsHide: true,
    }),
  );

  const start = async (port: number) => {
    const mcp = { url: `http://127.0.0.1:${port}/mcp`, authorization: `Bearer test-${port}` };
    const runtime = await start_acp_process(root, "", vi.fn(), mcp);
    const args = vi.mocked(spawn).mock.lastCall![1]!;
    const directory = args[args.indexOf("--gemini-dir") + 1]!;
    return {
      runtime,
      mcp,
      args,
      directory,
      config: path.join(directory, "config", "mcp_config.json"),
    };
  };
  const first = await start(43210);
  try {
    const second = await start(43211);
    try {
      expect(first.directory).not.toBe(second.directory);
      for (const { config, directory, mcp, args } of [first, second]) {
        expect(args.join(" ")).not.toContain(mcp.authorization);
        expect(JSON.parse(await readFile(config, "utf8"))).toMatchObject({
          mcpServers: {
            linguagacha: {
              url: mcp.url,
              headers: { Authorization: mcp.authorization },
              timeoutSeconds: -1,
            },
          },
        });
        // 只允许产品工具，不能意外恢复 CLI 自带的文件和终端工具。
        expect(
          await readFile(
            path.join(directory, "config", "agents", "linguagacha", "agent.md"),
            "utf8",
          ),
        ).toContain("tools: []");
        if (process.platform !== "win32") expect((await stat(config)).mode & 0o077).toBe(0);
      }
      await first.runtime.close();
      await expect(stat(first.directory)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(second.config, "utf8")).toContain(second.mcp.authorization);
    } finally {
      await second.runtime.close();
    }
  } finally {
    await first.runtime.close();
  }
});

it("启动失败时清理已分配的独占目录和凭据", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.stubEnv("LOCALAPPDATA", root);
  vi.stubEnv("HOME", root);
  vi.mocked(spawn).mockImplementationOnce(() =>
    actual.spawn(path.join(root, "missing-agy"), [], { stdio: "pipe" }),
  );
  await expect(
    start_acp_process(root, "", vi.fn(), {
      url: "http://127.0.0.1:1/mcp",
      authorization: "Bearer test",
    }),
  ).rejects.toMatchObject({
    code: "model.provider_failed",
    diagnostic_context: { reason: "acp_binary_not_found" },
  });
  expect(await readdir(path.join(root, "isolated"))).toEqual([]);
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
  await expect(start_acp_process(root, "", vi.fn())).rejects.toMatchObject({
    code: "model.provider_failed",
    diagnostic_context: { reason: "acp_binary_not_found", retryable: false },
  });

  await mkdir(path.dirname(fallback), { recursive: true });
  await writeFile(fallback, "");
  let running: ReturnType<typeof actual.spawn> | undefined;
  vi.mocked(spawn)
    .mockImplementationOnce(() =>
      actual.spawn(path.join(root, "missing-agy"), [], { stdio: "pipe" }),
    )
    .mockImplementationOnce(() => {
      running = actual.spawn(
        process.execPath,
        ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"],
        { stdio: "pipe", windowsHide: true },
      );
      return running;
    });

  try {
    const runtime = await start_acp_process(root, "http://proxy.test", vi.fn());
    expect(
      vi
        .mocked(spawn)
        .mock.calls.slice(1)
        .map(([bin]) => bin),
    ).toEqual([process.platform === "win32" ? "agy.exe" : "agy", fallback]);
    expect(vi.mocked(spawn).mock.calls[2]?.[1]).not.toContain("--log-file");
    const env = vi.mocked(spawn).mock.calls[2]?.[2]?.env ?? {};
    expect(env["AGY_CLI_DISABLE_AUTO_UPDATE"]).toBe("true");
    expect(
      Object.keys(env).filter((k) => k.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE"),
    ).toEqual(["AGY_CLI_DISABLE_AUTO_UPDATE"]);
    await runtime.close();
  } finally {
    running?.kill();
  }
});
