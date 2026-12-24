import { mkdir, mkdtempDisposable, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { default_native_fs } from "../../../native/native-fs";
import { prepare_node_environment } from "./prepare";

it("提交失败保留暂存，重试时清理残留并保留用户配置", async () => {
  await using directory = await mkdtempDisposable(path.join(os.tmpdir(), "lg-node-prepare-"));
  const root = path.join(directory.path, "userdata/node");
  const error = Object.assign(new Error("still busy"), { code: "EPERM" });
  vi.spyOn(default_native_fs, "rename_async").mockRejectedValueOnce(error);
  await expect(prepare_node_environment(root)).rejects.toBe(error);
  await expect(readFile(path.join(root, "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(path.join(`${root}.prepare`, "partial"), "previous");

  await prepare_node_environment(root);
  await expect(readFile(path.join(root, "partial"))).rejects.toMatchObject({ code: "ENOENT" });

  const config = path.join(root, "npmrc");
  await writeFile(config, "offline=true");
  // 即使工程已存在，也要在租约内回收上次中断的暂存目录。
  await mkdir(`${root}.prepare`);
  await writeFile(path.join(`${root}.prepare`, "partial"), "interrupted");
  await prepare_node_environment(root);
  expect(await readFile(config, "utf8")).toBe("offline=true");
  await expect(stat(`${root}.prepare`)).rejects.toMatchObject({ code: "ENOENT" });
});
