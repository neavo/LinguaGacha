import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { acquire_file_lock, with_file_lock } from "./file-lock";

it("等待耗尽时保留原持有人的锁，释放后下一次操作可以进入", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-file-lock-"));
  const target = path.join(tmp.path, "output");
  const policy = { retries: 1, minTimeout: 1, maxTimeout: 1 };
  const operation = vi.fn();
  const release = await acquire_file_lock(target, policy);
  try {
    await expect(with_file_lock(target, policy, operation)).rejects.toMatchObject({
      code: "ELOCKED",
    });
    expect(operation).not.toHaveBeenCalled();
  } finally {
    await release();
  }
  await with_file_lock(target, policy, operation);
  expect(operation).toHaveBeenCalledOnce();
});
