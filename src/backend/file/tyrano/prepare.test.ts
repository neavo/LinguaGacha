import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPackage } from "@electron/asar";
import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { write_tyrano_app } from "../../../test/tyrano-fixture";
import { stage_tyrano_source } from "./prepare";
import { discover_tyrano_source } from "./source";

function launcher(wire: string | null): Buffer {
  if (wire === null) return Buffer.from("MZ old electron");
  return Buffer.concat([
    Buffer.from("MZdL7pKGdnNz796PbbjQWNKmHXBZaB9tsX"),
    Buffer.from([1, wire.length]),
    Buffer.from(wire),
  ]);
}

async function packed_game(root: string, native: NativeFs, wire: string | null) {
  write_tyrano_app(native, path.join(root, "source"));
  await createPackage(path.join(root, "source"), path.join(root, "game/resources/app.asar"));
  native.write_file_sync(path.join(root, "game/Game.exe"), launcher(wire));
  return (await discover_tyrano_source(path.join(root, "game"), native))!;
}

it("允许的 fuse 展开归档并随事务退役", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-tyrano-stage-"));
  const native = new NativeFs();
  for (const [index, wire] of ([null, "1011000"] as const).entries()) {
    const dir = path.join(temp.path, `case-${index}`);
    const game = await packed_game(dir, native, wire);
    const staging = path.join(dir, "stage");
    const prepared = await stage_tyrano_source({ game, staging }, native);
    expect(prepared.changes?.removes).toEqual(["resources/app.asar"]);
    expect(prepared.changes?.writes).toContain("resources/app/data/scenario/first.ks");
    expect(native.read_text_file(path.join(staging, "resources/app/data/scenario/first.ks"))).toBe(
      "こんにちは[p]\n",
    );
  }
});

it("fuse 锁定或提前取消时拒绝展开且不创建暂存目录", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-tyrano-fuse-"));
  const native = new NativeFs();
  for (const wire of ["0000100", "0000010"]) {
    const dir = path.join(temp.path, wire);
    const game = await packed_game(dir, native, wire);
    await expect(
      stage_tyrano_source({ game, staging: path.join(dir, "stage") }, native),
    ).rejects.toThrow(/only loads a verified app\.asar/u);
    expect(fs.existsSync(path.join(dir, "stage"))).toBe(false);
  }
  const abort_dir = path.join(temp.path, "abort");
  const game = await packed_game(abort_dir, native, null);
  await expect(
    stage_tyrano_source(
      { game, staging: path.join(abort_dir, "stage") },
      native,
      AbortSignal.abort(),
    ),
  ).rejects.toThrow();
  expect(fs.existsSync(path.join(abort_dir, "stage"))).toBe(false);
});
