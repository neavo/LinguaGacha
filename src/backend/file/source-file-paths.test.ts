import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../native/native-fs";
import {
  assert_game_path_spellings,
  collect_existing_files,
  sort_game_paths,
  validate_game_path,
} from "./source-file-paths";

it("游戏路径排序、管理路径冲突校验与父目录拼写一致性", () => {
  expect(
    sort_game_paths(["Data/a.json", "Data/a/z.json", "Data/System.json", "Data/a/A.json"]),
  ).toEqual(["Data/a/A.json", "Data/a/z.json", "Data/a.json", "Data/System.json"]);

  for (const blocked of [
    "backup_lg/a.json",
    ".tmp/a.json",
    "backup_lg_20261015_093000/a",
    "BACKUP_LG_20261015_093000_1/a",
  ]) {
    expect(() => validate_game_path(blocked)).toThrow("Member conflicts with preparation files");
  }
  for (const allowed of [
    ".lg-original/a",
    "backup_lg_20261015_093000_0/a",
    "backup_lg_invalid/a",
  ]) {
    expect(() => validate_game_path(allowed)).not.toThrow();
  }
  expect(() => assert_game_path_spellings(["New/a.txt", "new/b.txt"])).toThrow();
  expect(() => assert_game_path_spellings(["New/a.txt", "New/b.txt"])).not.toThrow();
});

it("已有文件收集保留顺序与初始集合，并响应取消信号", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-collect-"));
  const native = new NativeFs();
  native.write_file_sync(path.join(temp.path, "Data/a.txt"), "a");
  native.write_file_sync(path.join(temp.path, "Data/nested/b.txt"), "b");

  const files = new Set(["existing"]);
  collect_existing_files(temp.path, "Data", files, native);
  collect_existing_files(temp.path, "missing", files, native);
  expect([...files]).toEqual(["existing", "Data/a.txt", "Data/nested/b.txt"]);

  for (const phase of ["before", "during"] as const) {
    const controller = new AbortController();
    const read = native.read_dirents.bind(native);
    const spy =
      phase === "during"
        ? vi.spyOn(native, "read_dirents").mockImplementation((dir) => {
            const entries = read(dir);
            controller.abort(new Error("cancel collection"));
            return entries;
          })
        : undefined;
    if (phase === "before") controller.abort(new Error("cancel collection"));
    const out = new Set<string>();
    expect(() => collect_existing_files(temp.path, "Data", out, native, controller.signal)).toThrow(
      "cancel collection",
    );
    expect(out.size).toBe(0);
    spy?.mockRestore();
  }
});

it("目录链接、悬空链接、枚举竞态替换及访问异常均拒绝收集", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-collect-link-"));
  const native = new NativeFs();
  fs.mkdirSync(path.join(temp.path, "Data/nested"), { recursive: true });
  fs.mkdirSync(path.join(temp.path, "outside"));
  fs.symlinkSync(path.join(temp.path, "outside"), path.join(temp.path, "Data/link"), "junction");

  for (const name of ["Data", "Data/link", "Data/link/missing"]) {
    expect(() => collect_existing_files(temp.path, name, new Set(), native)).toThrow("Unsafe");
  }
  fs.rmdirSync(path.join(temp.path, "outside"));
  expect(() => collect_existing_files(temp.path, "Data/link", new Set(), native)).toThrow("Unsafe");

  fs.unlinkSync(path.join(temp.path, "Data/link"));
  fs.mkdirSync(path.join(temp.path, "outside"));
  const read = native.read_dirents.bind(native);
  const spy = vi.spyOn(native, "read_dirents").mockImplementationOnce((dir) => {
    const entries = read(dir);
    fs.rmdirSync(path.join(temp.path, "Data/nested"));
    fs.symlinkSync(
      path.join(temp.path, "outside"),
      path.join(temp.path, "Data/nested"),
      "junction",
    );
    return entries;
  });
  expect(() => collect_existing_files(temp.path, "Data", new Set(), native)).toThrow("Unsafe");
  spy.mockImplementation(() => {
    throw new Error("access denied");
  });
  expect(() => collect_existing_files(temp.path, "Data", new Set(), native)).toThrow(
    "access denied",
  );
});
