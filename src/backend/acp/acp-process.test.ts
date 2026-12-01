import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { cleanup_stale_acp_dirs } from "./acp-process";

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
