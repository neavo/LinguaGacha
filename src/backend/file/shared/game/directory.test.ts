import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { spy_rename } from "../../../../test/native-fs-fixture";
import { NativeFs } from "../../../../native/native-fs";
import { NativePathPolicy } from "../../../../native/native-path";
import { write_game_directory, type GameDirectoryChanges } from "./directory";
import { GameDirectoryOperations } from "./game-directory-operations";

/** 同一计划覆盖替换、新增、创建空目录和移除旧归档。 */
function fixture(root: string) {
  fs.mkdirSync(path.join(root, "existing-directory"), { recursive: true });
  fs.writeFileSync(path.join(root, "existing-directory/keep.txt"), "keep");
  fs.writeFileSync(path.join(root, "existing.txt"), "original");
  fs.writeFileSync(path.join(root, "archive.bin"), "archive");
  return async (staging: string) => {
    fs.writeFileSync(path.join(staging, "existing.txt"), "replacement");
    fs.mkdirSync(path.join(staging, "new"));
    fs.writeFileSync(path.join(staging, "new/added.txt"), "added");
    return {
      writes: ["existing.txt", "new/added.txt"],
      directories: ["empty/nested", "existing-directory/empty"],
      removes: ["archive.bin"],
    };
  };
}

it("正常提交通过同卷移动落盘并支持清理失败后的终态回收", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-dir-commit-"));
  const native = new NativeFs();
  const stage = fixture(temp.path);
  const copy = vi.spyOn(native, "copy_file");
  const log = { warning: vi.fn() };
  const ops = new GameDirectoryOperations(native, log);
  vi.spyOn(native, "remove_async").mockRejectedValueOnce(new Error("cleanup failure"));

  await write_game_directory(
    temp.path,
    native,
    async (staging) => {
      const p = await stage(staging);
      return { ...p, directories: [...p.directories, "empty/nested"] };
    },
    undefined,
    ops.report_cleanup,
  );
  expect(copy).not.toHaveBeenCalled();
  expect(fs.statSync(path.join(temp.path, "empty/nested")).isDirectory()).toBe(true);
  expect(fs.statSync(path.join(temp.path, "existing-directory/empty")).isDirectory()).toBe(true);
  expect(fs.readFileSync(path.join(temp.path, "new/added.txt"), "utf8")).toBe("added");
  expect(fs.readFileSync(path.join(temp.path, "existing.txt"), "utf8")).toBe("replacement");
  expect(fs.existsSync(path.join(temp.path, "archive.bin"))).toBe(false);
  expect(fs.existsSync(path.join(temp.path, "backup_lg"))).toBe(false);
  expect(log.warning).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    source: "game_directory",
    context: { directory: expect.stringContaining(path.join(".tmp", "garbage")) },
    error: expect.objectContaining({ message: "cleanup failure" }),
    targets: { window: false },
  });

  await write_game_directory(temp.path, native, async (staging) => {
    native.write_file_sync(path.join(staging, "next.txt"), "next");
    return { writes: ["next.txt"] };
  });
  expect(native.read_text_file(path.join(temp.path, "next.txt"))).toBe("next");
  expect(fs.existsSync(path.join(temp.path, ".tmp"))).toBe(false);
});

it("提交退避期间取消，不再写入且恢复已移动的原文件", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-dir-cancel-"));
  const controller = new AbortController();
  const policy = new NativePathPolicy();
  vi.spyOn(policy, "is_windows").mockReturnValue(true);
  const target = path.join(tmp.path, "existing.txt");
  const rename = fs.promises.rename;
  let attempts = 0;
  vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
    if (String(from).endsWith(path.join("stage", "existing.txt"))) {
      attempts++;
      setImmediate(() => controller.abort(new Error("cancel during retry")));
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    await rename(from, to);
  });
  await expect(
    write_game_directory(tmp.path, new NativeFs(policy), fixture(tmp.path), controller.signal),
  ).rejects.toThrow("cancel during retry");
  expect(attempts).toBe(1);
  expect(fs.readFileSync(target, "utf8")).toBe("original");
  expect(fs.existsSync(path.join(tmp.path, ".tmp"))).toBe(false);
});

it("任意提交阶段失败/取消、缺失移除目标及阶段切换失败均按原子语义处理", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-dir-rollback-"));
  for (const phase of [
    "save",
    "save-cancel",
    "directory",
    "directory-cancel",
    "commit",
    "remove",
    "cancel",
  ] as const) {
    const dir = path.join(temp.path, phase);
    const stage = fixture(dir);
    const native = new NativeFs();
    const controller = new AbortController();
    if (phase === "directory" || phase === "directory-cancel") {
      const create = native.make_dir_exclusive.bind(native);
      vi.spyOn(native, "make_dir_exclusive").mockImplementation(async (d) => {
        if (phase === "directory" && d === path.join(dir, "empty/nested"))
          throw new Error("directory failure");
        await create(d);
        if (phase === "directory-cancel" && d === path.join(dir, "empty"))
          controller.abort(new Error("directory-cancel failure"));
      });
    } else if (phase === "save" || phase === "save-cancel" || phase === "remove") {
      spy_rename(native, async (from, to, move) => {
        if (phase === "save-cancel" && from.includes(path.sep + "stage" + path.sep))
          throw new Error("Unexpected write after cancellation");
        if (to.includes(path.sep + "rollback" + path.sep)) {
          if (phase === "save" || (phase === "remove" && from.endsWith("archive.bin")))
            throw new Error(phase + " failure");
          await move();
          if (phase === "save-cancel") controller.abort(new Error("save-cancel failure"));
        } else await move();
      });
    } else {
      spy_rename(native, async (from, to, move) => {
        await move();
        if (from.includes(path.sep + "stage" + path.sep) && to.endsWith("added.txt")) {
          if (phase === "cancel") controller.abort(new Error("cancel failure"));
          else throw new Error("commit failure");
        }
      });
    }
    await expect(write_game_directory(dir, native, stage, controller.signal)).rejects.toThrow(
      phase + " failure",
    );
    expect(fs.readFileSync(path.join(dir, "existing.txt"), "utf8")).toBe("original");
    expect(fs.readFileSync(path.join(dir, "archive.bin"), "utf8")).toBe("archive");
    expect(fs.existsSync(path.join(dir, "new"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "empty"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".tmp"))).toBe(false);
  }

  const missing_dir = path.join(temp.path, "missing-remove");
  const native = new NativeFs();
  native.write_file_sync(path.join(missing_dir, "old"), "original");
  await expect(
    write_game_directory(missing_dir, native, async (staging) => {
      native.write_file_sync(path.join(staging, "old"), "replacement");
      native.write_file_sync(path.join(staging, "new"), "added");
      return { writes: ["old", "new"], removes: ["missing"] };
    }),
  ).rejects.toThrow("ENOENT");
  expect(native.read_text_file(path.join(missing_dir, "old"))).toBe("original");
  expect(fs.readdirSync(missing_dir)).toEqual(["old"]);

  for (const phase of ["writing", "garbage"] as const) {
    const pdir = path.join(temp.path, `phase-${phase}`);
    const local = new NativeFs();
    local.write_file_sync(path.join(pdir, "original"), "old");
    spy_rename(local, async (_from, to, move) => {
      if (path.basename(path.dirname(to)) === phase) throw new Error("phase failure");
      await move();
    });
    await expect(
      write_game_directory(pdir, local, async (staging) => {
        local.write_file_sync(path.join(staging, "original"), "new");
        return { writes: ["original"] };
      }),
    ).rejects.toThrow(phase === "garbage" ? "Final state unconfirmed" : "phase failure");
    expect(local.read_text_file(path.join(pdir, "original"))).toBe(
      phase === "garbage" ? "new" : "old",
    );
    if (phase === "garbage") {
      const stage = vi.fn(async () => ({ writes: [] }));
      await expect(write_game_directory(pdir, local, stage)).rejects.toThrow(
        "Unfinished game operation",
      );
      expect(stage).not.toHaveBeenCalled();
    }
  }
});

it("恢复失败保留回滚/暂存材料、已有 .tmp 不被接管，新目录失败完整清理", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-dir-recovery-"));

  // 1) 空目录恢复失败与文件恢复失败
  const d1 = path.join(temp.path, "dir-fail");
  const n1 = new NativeFs();
  const s1 = fixture(d1);
  spy_rename(n1, async (from, _to, move) => {
    if (from === path.join(d1, "archive.bin")) throw new Error("remove failure");
    await move();
  });
  const rmdir1 = n1.remove_empty_dir.bind(n1);
  vi.spyOn(n1, "remove_empty_dir").mockImplementation((d) => {
    if (d === path.join(d1, "empty/nested")) throw new Error("directory restore failure");
    rmdir1(d);
  });
  await expect(write_game_directory(d1, n1, s1)).rejects.toThrow(
    /Recovery or cleanup failed:.*directory restore failure/u,
  );
  expect(fs.readFileSync(path.join(d1, "existing.txt"), "utf8")).toBe("original");
  expect(fs.existsSync(path.join(d1, ".tmp"))).toBe(true);

  const d2 = path.join(temp.path, "file-fail");
  const n2 = new NativeFs();
  const s2 = fixture(d2);
  spy_rename(n2, async (from, to, move) => {
    if (to.endsWith("added.txt")) throw new Error("commit failed");
    if (from.includes(path.sep + "rollback" + path.sep)) throw new Error("restore failed");
    await move();
  });
  await expect(write_game_directory(d2, n2, s2)).rejects.toThrow(
    /Rollback:.*rollback[\s\S]*Recovery or cleanup failed:.*restore failed[\s\S]*Staging:/u,
  );
  const exec_id = fs.readdirSync(path.join(d2, ".tmp/writing"))[0]!;
  expect(
    fs.readFileSync(path.join(d2, ".tmp/writing", exec_id, "rollback/existing.txt"), "utf8"),
  ).toBe("original");

  const d3 = path.join(temp.path, "occupied-tmp");
  const n3 = new NativeFs();
  n3.write_file_sync(path.join(d3, ".tmp/keep"), "recovery");
  const stage = vi.fn(async () => ({ writes: [] }));
  await expect(write_game_directory(d3, n3, stage)).rejects.toThrow();
  expect(stage).not.toHaveBeenCalled();

  for (const failure of ["stage", "commit", "cancel"] as const) {
    const sub = path.join(temp.path, "new-" + failure);
    fs.mkdirSync(sub);
    const local = new NativeFs();
    const controller = new AbortController();
    spy_rename(local, async (_from, to, move) => {
      if (failure === "commit" && to.endsWith("second")) throw new Error("injected commit");
      await move();
      if (failure === "cancel") controller.abort(new Error("injected cancel"));
    });
    await expect(
      write_game_directory(
        path.join(sub, "output/game"),
        local,
        async (staging) => {
          local.write_file_sync(path.join(staging, "first"), "one");
          local.write_file_sync(path.join(staging, "second"), "two");
          if (failure === "stage") throw new Error("injected stage");
          return { writes: ["first", "second"] };
        },
        controller.signal,
      ),
    ).rejects.toThrow("injected");
    expect(fs.readdirSync(sub)).toEqual([]);
  }
});

it("提交前拒绝计划冲突、路径/大小写冲突、链接祖先与跨平台同目录异拼写", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-dir-conflict-"));
  const native = new NativeFs();
  const dir = path.join(temp.path, "game");
  native.write_file_sync(path.join(dir, "existing-directory/keep.txt"), "keep");
  native.write_file_sync(path.join(dir, "occupied"), "original");

  const invalid: GameDirectoryChanges[] = [
    { writes: ["added.txt", "added.txt"] },
    { writes: [], removes: ["occupied", "occupied"] },
    { writes: ["occupied"], removes: ["occupied"] },
    { writes: ["added.txt"], directories: ["occupied"] },
    { writes: ["occupied/nested.txt"] },
    { writes: ["new"], directories: ["new/nested"] },
    { writes: ["existing-directory"] },
    { writes: ["existing-directory/KEEP.txt"] },
    { writes: ["backup_lg/a.txt"] },
    { writes: ["added.txt"], directories: ["Existing-directory/new"] },
    { writes: ["added.txt"], directories: ["new", "New/nested"] },
    { writes: ["added.txt"], directories: ["../outside"] },
    { writes: ["added.txt"], directories: ["new/"] },
    { writes: ["added.txt"], directories: ["backup_lg/new"] },
  ];
  for (const plan of invalid) {
    await expect(
      write_game_directory(dir, native, async (staging) => {
        for (const name of plan.writes) await native.write_file(path.join(staging, name), "new");
        return plan;
      }),
    ).rejects.toThrow();
  }
  expect(fs.readdirSync(dir).sort()).toEqual(["existing-directory", "occupied"]);

  const link_root = path.join(temp.path, "link-game");
  const outside = path.join(temp.path, "outside");
  fs.mkdirSync(link_root);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(link_root, "link"), "junction");
  await expect(
    write_game_directory(link_root, native, async () => ({
      writes: [],
      directories: ["link/empty"],
    })),
  ).rejects.toThrow("Unsafe game filesystem path");
  expect(fs.readdirSync(outside)).toEqual([]);

  const case_root = path.join(temp.path, "case-game");
  native.write_file_sync(path.join(case_root, "keep.txt"), "original");
  const read = native.read_dirents.bind(native);
  vi.spyOn(native, "read_dirents").mockImplementation((d) => {
    const entries = read(d);
    if (d !== case_root) return entries;
    const orig = entries.find((e) => e.name === "keep.txt")!;
    return ["Keep.txt", "keep.txt"].map((name) =>
      Object.assign(Object.create(Object.getPrototypeOf(orig)), orig, { name }),
    );
  });
  await expect(
    write_game_directory(case_root, native, async (staging) => {
      fs.writeFileSync(path.join(staging, "keep.txt"), "translated");
      return { writes: ["keep.txt"] };
    }),
  ).rejects.toThrow("Game path differs only by case");
});
