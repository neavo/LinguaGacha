import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../../native/native-fs";
import { complete_game_preparation } from "./preparation";
import { collect_game_file_list, collect_game_source_files } from "./source-files";

it("文件清单合并暂存/排除且不读内容，收集拒绝链接、大小写冲突、越界与取消", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-source-files-"));
  const native = new NativeFs();
  for (const name of [
    "data/Text.json",
    "notes.txt",
    "img/actor.png",
    "removed.bin",
    ".tmp/stage/hidden.txt",
  ]) {
    native.write_file_sync(path.join(temp.path, name), "fixture");
  }
  const read = vi.spyOn(native, "read_file");
  expect(
    collect_game_file_list(temp.path, native, undefined, {
      files: new Map([
        ["data/Text.json", null],
        ["staged.bin", null],
      ]),
      excluded: ["removed.bin"],
    }),
  ).toEqual(["data/Text.json", "img/actor.png", "notes.txt", "staged.bin"]);
  expect(read).not.toHaveBeenCalled();

  for (const kind of ["link", "staged-link", "case", "unsafe", "cancel"] as const) {
    const dir = path.join(temp.path, kind);
    native.write_file_sync(path.join(dir, "data/System.json"), "{}");
    const staging = path.join(dir, ".tmp/stage");
    const controller = new AbortController();
    const writes: string[] = [];
    if (kind === "cancel") controller.abort(new Error("cancel source files"));
    if (kind === "unsafe") writes.push("../outside.json");
    if (kind === "case") {
      writes.push("data/system.json");
      native.write_file_sync(path.join(staging, writes[0]!), "staged");
    }
    if (kind.endsWith("link")) {
      const outside = path.join(dir, "outside");
      native.write_file_sync(path.join(outside, "a.ttf"), "outside");
      const base = kind === "link" ? dir : staging;
      native.make_dir(base);
      native.create_directory_link(outside, path.join(base, "fonts"));
      if (kind === "staged-link") writes.push("fonts/a.ttf");
    }
    expect(() =>
      collect_game_source_files(
        dir,
        ["data", "fonts"],
        (files) => [...files.keys()],
        () => false,
        native,
        controller.signal,
        complete_game_preparation(staging, { writes }).sources,
      ),
    ).toThrow();
  }
});
