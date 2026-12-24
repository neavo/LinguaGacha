import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import * as locks from "./file-lock";
import { rename } from "./workspace-fs";

it("通过目录别名并发发布同一目标，保留胜者的内容和未提交的源文件", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-publish-"));
  const root = path.join(tmp.path, "work");
  const alias = path.join(tmp.path, "alias");
  fs.mkdirSync(root);
  fs.symlinkSync(root, alias, "junction");
  const target = path.join(root, "book");
  const names = ["first", "second"];
  for (const name of names) fs.writeFileSync(path.join(root, name), name);

  const results = await Promise.allSettled(
    names.map((name, i) =>
      rename(path.join(root, name), path.join(i ? alias : root, "book"), { overwrite: false }),
    ),
  );
  const winner = fs.readFileSync(target, "utf8");
  for (const [i, name] of names.entries()) {
    const source = path.join(root, name);
    if (winner === name) {
      expect(results[i]?.status).toBe("fulfilled");
      expect(fs.existsSync(source)).toBe(false);
    } else {
      expect(results[i]).toMatchObject({ status: "rejected", reason: { code: "EEXIST" } });
      expect(fs.readFileSync(source, "utf8")).toBe(name);
    }
  }
});

it("发布成功后解锁失败只告警，发布和解锁均失败时保留两个错误", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-unlock-"));
  const source = path.join(tmp.path, "stage");
  const target = path.join(tmp.path, "target");
  const failure = new Error("unlock failed");
  vi.spyOn(locks, "acquire_file_lock").mockResolvedValue(async () => {
    throw failure;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  fs.writeFileSync(source, "original");
  await rename(source, target, { overwrite: false });
  expect(warn).toHaveBeenCalledOnce();

  fs.writeFileSync(source, "another");
  await expect(rename(source, target, { overwrite: false })).rejects.toMatchObject({
    errors: [expect.objectContaining({ code: "EEXIST" }), failure],
  });
  expect(fs.readFileSync(target, "utf8")).toBe("original");
});
