import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { read_translation_target_file } from "./translation-target-file";

/** 每个用例独占目录，允许从 `work/` 构造指向相邻目录的链接。 */
function fixture() {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-targets-"));
  const work = path.join(root.path, "work");
  fs.mkdirSync(work);
  const native = new NativeFs();
  const signal = new AbortController().signal;
  return {
    ...root,
    work,
    read: (file = "work/targets.json") =>
      read_translation_target_file(native, root.path, file, signal),
    write: (content: string) => fs.writeFileSync(path.join(work, "targets.json"), content),
  };
}

it("批译清单合并重复目标，同一条目指纹冲突时拒绝整份清单", async () => {
  using f = fixture();
  const first = { item_id: 2, fp: "abcd" };
  const second = { item_id: 1, fp: "efgh" };
  f.write(JSON.stringify({ target_language: "ZH", items: [first, second, first] }));
  const snapshot = await f.read();
  f.write(JSON.stringify({ target_language: "ZH", items: [first, { ...first, fp: "next" }] }));
  await expect(f.read()).rejects.toMatchObject({
    code: "request.validation_failed",
    public_details: { reason: "conflicting_target_fp", item_id: 2 },
  });
  expect(snapshot).toEqual({ target_language: "ZH", items: [first, second] });
});

it("清单路径受工作目录约束，拒绝绝对路径、上级目录和越界链接", async () => {
  using f = fixture();
  const outside = path.join(f.path, "other");
  fs.mkdirSync(outside);
  const valid = JSON.stringify({ target_language: "ZH", items: [{ item_id: 1, fp: "abcd" }] });
  f.write(valid);
  fs.writeFileSync(path.join(outside, "data.json"), valid);
  fs.symlinkSync(outside, path.join(f.work, "linked"), "junction");
  for (const file of [
    path.join(f.work, "targets.json"),
    "work/../other/data.json",
    "work/linked/data.json",
  ])
    await expect(f.read(file)).rejects.toMatchObject({ code: "request.validation_failed" });
});

it("读取失败、JSON 损坏与目标结构错误分别报告，禁止空清单退化为全量翻译", async () => {
  using f = fixture();
  await expect(f.read()).rejects.toMatchObject({ code: "file.not_found" });
  f.write("{");
  await expect(f.read()).rejects.toMatchObject({ code: "file.parse_failed" });
  for (const items of [[], [{ item_id: 1.5, fp: "id" }], [{ item_id: 1 }]]) {
    f.write(JSON.stringify({ target_language: "ZH", items }));
    await expect(f.read()).rejects.toMatchObject({ code: "file.invalid_structure" });
  }
});
