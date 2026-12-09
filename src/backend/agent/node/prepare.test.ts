import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { prepare_node_environment } from "./prepare";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => {}) }));

let directory: string;
let root: string;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("process", { ...process, platform: "win32" });
  directory = await mkdtemp(path.join(os.tmpdir(), "lg-node-prepare-"));
  root = path.join(directory, "userdata/node");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

it("Windows EPERM/EBUSY 短暂占用重试成功，非重试错误或非 Windows 立即抛出", async () => {
  for (const code of ["EPERM", "EBUSY"]) {
    const target = path.join(directory, `ok-${code}`);
    vi.mocked(rename).mockClear();
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("busy"), { code }));
    await prepare_node_environment(target);
    expect(rename).toHaveBeenCalledTimes(2);
    await expect(readFile(path.join(`${target}.prepare`, "package.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }

  for (const [platform, code] of [
    ["win32", "EIO"],
    ["linux", "EPERM"],
  ] as const) {
    vi.stubGlobal("process", { ...process, platform });
    vi.mocked(rename).mockClear();
    vi.mocked(setTimeout).mockClear();
    const err = Object.assign(new Error("rename failed"), { code });
    vi.mocked(rename).mockRejectedValueOnce(err);
    await expect(
      prepare_node_environment(path.join(directory, `${platform}-${code}`)),
    ).rejects.toBe(err);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(setTimeout).not.toHaveBeenCalled();
  }
});

it("持续占用有界失败，重试回收暂存材料并保留已初始化的用户文件", async () => {
  const error = Object.assign(new Error("still busy"), { code: "EPERM" });
  vi.mocked(rename).mockRejectedValue(error);
  await expect(prepare_node_environment(root)).rejects.toBe(error);
  await expect(readFile(path.join(root, "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(path.join(`${root}.prepare`, "partial"), "previous");

  vi.mocked(rename).mockReset();
  await prepare_node_environment(root);
  await expect(readFile(path.join(root, "partial"))).rejects.toMatchObject({ code: "ENOENT" });

  await mkdir(`${root}.prepare`);
  await writeFile(path.join(`${root}.prepare`, "partial"), "interrupted");
  await writeFile(path.join(root, "user.txt"), "keep");
  await prepare_node_environment(root);
  expect(await readFile(path.join(root, "user.txt"), "utf8")).toBe("keep");
  await expect(readFile(path.join(`${root}.prepare`, "partial"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
