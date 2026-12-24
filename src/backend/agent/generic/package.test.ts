import { mkdir, readFile, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { pack, unpack } from "./package";

it("并发封包只允许一次发布，往返保留成员并拒绝覆盖已有目标", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-package-"));
  const source = path.join(temporary.path, "source");
  const output = path.join(temporary.path, "data.generic");
  const extracted = path.join(temporary.path, "extracted");
  await mkdir(path.join(source, "assets"), { recursive: true });
  await writeFile(path.join(source, "items.json"), '[{"message":"text"}]');
  await writeFile(path.join(source, "assets", "source.txt"), "original");

  const results = await Promise.allSettled([pack(source, output), pack(source, output)]);
  expect(results).toContainEqual({
    status: "fulfilled",
    value: { output_path: output, members: 2 },
  });
  expect(results).toContainEqual({
    status: "rejected",
    reason: expect.objectContaining({ code: "EEXIST" }),
  });
  await expect(unpack(output, extracted)).resolves.toMatchObject({
    members: ["assets/source.txt", "items.json"],
  });
  expect(await readFile(path.join(extracted, "assets", "source.txt"), "utf8")).toBe("original");
  await expect(pack(source, output)).rejects.toThrow("already exists");
  await expect(unpack(output, extracted)).rejects.toThrow("already exists");
  expect(fs.readdirSync(temporary.path).sort()).toEqual(["data.generic", "extracted", "source"]);
});

it("损坏的包不会留下正式目录或暂存材料", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-unpack-"));
  const source = path.join(tmp.path, "broken.generic");
  await writeFile(source, "invalid zip");
  await expect(unpack(source, path.join(tmp.path, "out"))).rejects.toThrow();
  expect(fs.readdirSync(tmp.path)).toEqual(["broken.generic"]);
});
