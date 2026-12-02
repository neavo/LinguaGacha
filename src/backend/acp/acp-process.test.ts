import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { start_acp_process, cleanup_stale_acp_dirs } from "./acp-process";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

it("回收已退出宿主的目录并保留存活实例", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
  try {
    for (const [name, pid] of [
      ["agy-active", process.pid],
      ["agy-stale", 2147483647],
    ] as const) {
      const dir = path.join(root, name);
      await mkdir(dir);
      await writeFile(path.join(dir, "owner.json"), JSON.stringify({ pid }));
    }
    await cleanup_stale_acp_dirs(root);
    expect(await readdir(root)).toEqual(["agy-active"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])("启动隔离选项 %s 时仅写入静态宿主声明", async (isolated) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
  const stopped = new Error("test spawn boundary");
  vi.mocked(spawn).mockImplementation((_command, args) => {
    if (!Array.isArray(args)) throw new Error("Missing CLI arguments");
    expect(args.includes("--process-per-session")).toBe(isolated);
    const gemini = args[args.indexOf("--gemini-dir") + 1]!;
    const agent = readFileSync(path.join(gemini, "config", "agents", "lg", "agent.md"), "utf8");
    expect(agent).toMatch(/\ntools: \[\]\n---\n$/u);
    throw stopped;
  });
  try {
    await expect(start_acp_process(root, isolated, "http://localhost", () => {})).rejects.toBe(
      stopped,
    );
    expect(await readdir(root)).toEqual([]);
  } finally {
    vi.mocked(spawn).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});
