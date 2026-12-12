import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { NativeFs } from "../../../native/native-fs";
import { AGENT_WORKSPACE_LIMIT, AgentWorkspaceDirectories } from "./directories";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function make_root(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

it("按时间清理会话并保留链接目标、其它目录与所有已打开会话；撞名自动重试", async () => {
  const dir = make_root("lg-workspaces-");
  const root = path.join(dir, "workspace");
  const native = new NativeFs();
  const report = vi.fn();
  const directories = new AgentWorkspaceDirectories(root, native, report);

  // 路径校验：接受既有身份，拒绝越界目录名。
  for (const id of ["-t75szF5", "abCD12_3", "chat-long-name"]) {
    expect(directories.path(id)).toBe(path.join(root, id));
  }
  for (const bad of ["", ".", "..", "../other", "..\\other", "/other", "C:other", "a\0b", ".. "]) {
    expect(() => directories.path(bad)).toThrowError(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  }

  // 撞名重试且不破坏既有目录内容。
  fs.mkdirSync(directories.path("00000000"), { recursive: true });
  fs.writeFileSync(path.join(directories.path("00000000"), "keep"), "existing");
  const allocated = await directories.create("00000000");
  expect(allocated).not.toBe("00000000");
  expect(fs.readFileSync(path.join(directories.path("00000000"), "keep"), "utf8")).toBe("existing");
  fs.rmSync(directories.path("00000000"), { recursive: true, force: true });
  fs.rmSync(directories.path(allocated), { recursive: true, force: true });

  // 按时间淘汰，删除失败下次重试，不删链接目标与无关目录。
  const ids: string[] = [];
  for (let i = 0; i < AGENT_WORKSPACE_LIMIT + 2; i++) {
    const id = i === 1 ? "-t75szF5" : await directories.create();
    if (i === 1) fs.mkdirSync(directories.path(id));
    ids.push(id);
    fs.utimesSync(directories.path(id), 1_600_000_000 + i, 1_600_000_000 + i);
  }
  const unrelated = path.join(root, "unrelated");
  fs.mkdirSync(unrelated);
  fs.utimesSync(unrelated, 1, 1);
  const shared = path.join(dir, "runtime");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, "keep"), "keep");
  native.create_directory_link(shared, path.join(directories.path(ids[1]!), "node_modules"));
  fs.utimesSync(directories.path(ids[1]!), 1_600_000_001, 1_600_000_001);

  const orig_remove = native.remove_async.bind(native);
  vi.spyOn(native, "remove_async").mockRejectedValueOnce(new Error("busy"));
  await directories.prune(new Set([ids[0]!]));
  expect(report).toHaveBeenCalledOnce();
  vi.mocked(native.remove_async).mockImplementation(orig_remove);
  await directories.prune(new Set([ids[0]!]));
  expect(fs.readdirSync(root)).toHaveLength(AGENT_WORKSPACE_LIMIT + 1);
  expect(fs.existsSync(unrelated)).toBe(true);
  expect(fs.existsSync(directories.path(ids[1]!))).toBe(false);
  expect(fs.readFileSync(path.join(shared, "keep"), "utf8")).toBe("keep");
  await directories.touch(ids[0]!);
  expect(native.stat(directories.path(ids[0]!)).mtimeMs).toBeGreaterThan(1_600_000_100_000);

  // 打开会话超过保留上限时全部保留。
  using open_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-open-ws-"));
  const open_dirs = new AgentWorkspaceDirectories(open_root.path, native, vi.fn());
  const open = new Set<string>();
  for (let i = 0; i <= AGENT_WORKSPACE_LIMIT; i++) open.add(await open_dirs.create());
  await open_dirs.create();
  open_dirs.schedule_prune(open);
  open_dirs.schedule_prune(open);
  await open_dirs.drain_prune();
  expect(new Set(fs.readdirSync(open_root.path))).toEqual(open);
});

it("认领支持同路径与移走复用，现存所有者或在用身份触发隔离副本，拷贝失败清理半成品", async () => {
  const root = make_root("lg-workspace-claim-");
  const workspace = path.join(root, "workspace");
  const native = new NativeFs();
  const directories = new AgentWorkspaceDirectories(workspace, native, vi.fn());
  const original = path.join(root, "original.lg");
  const moved = path.join(root, "moved.lg");
  const duplicate = path.join(root, "duplicate.lg");
  fs.writeFileSync(original, "");

  const id = await directories.create();
  expect(await directories.claim(id, original, false)).toBe(id);
  fs.renameSync(original, moved);
  expect(await directories.claim(id, moved, false)).toBe(id);
  expect(fs.readFileSync(path.join(directories.path(id), ".project-path"), "utf8")).toBe(moved);

  // 现存所有者（inUse=false）与在用身份（inUse=true）均复制 work/uploads 且跳过目录链接与临时文件。
  const source = directories.path(id);
  for (const name of ["work", "uploads", "sources", "run", "changes"]) {
    fs.mkdirSync(path.join(source, name));
    fs.writeFileSync(path.join(source, name, "entry"), name);
  }
  fs.writeFileSync(path.join(source, "items.jsonl"), "transient");
  native.create_directory_link(path.join(source, "sources"), path.join(source, "work", "link"));

  for (const in_use of [false, true]) {
    const copy = await directories.claim(id, duplicate, in_use);
    const dest = directories.path(copy);
    expect(copy).not.toBe(id);
    expect(fs.readdirSync(dest).sort()).toEqual([".project-path", "uploads", "work"]);
    expect(fs.readFileSync(path.join(dest, "work", "entry"), "utf8")).toBe("work");
    expect(fs.readdirSync(path.join(dest, "work"))).toEqual(["entry"]);
    fs.writeFileSync(path.join(dest, "work", "entry"), "isolated");
    expect(fs.readFileSync(path.join(source, "work", "entry"), "utf8")).toBe("work");
  }

  // 顶层目录链接跳过，拷贝失败清理已创建副本并保留原错误。
  fs.rmSync(path.join(source, "uploads"), { recursive: true });
  native.create_directory_link(path.join(source, "work"), path.join(source, "uploads"));
  const copy = await directories.claim(id, duplicate, true);
  expect(fs.readdirSync(directories.path(copy)).sort()).toEqual([".project-path", "work"]);
  const before = fs.readdirSync(workspace).sort();
  const failure = new Error("copy failed");
  vi.spyOn(native, "copy_dir_async").mockRejectedValueOnce(failure);
  await expect(directories.claim(id, duplicate, true)).rejects.toBe(failure);
  expect(fs.readdirSync(workspace).sort()).toEqual(before);
});
