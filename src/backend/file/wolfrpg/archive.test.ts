import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { wolf_archive_fixture } from "../../../test/wolf-archive-fixture";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { BINARY_IO_CHUNK_BYTES } from "../shared/binary";
import { read_wolf_archive } from "./archive";

// 缩小分块以覆盖跨块读写，独立打包器向量仍按原始大小解码。
vi.mock(import("../shared/binary"), async (original) => ({
  ...(await original()),
  BINARY_IO_CHUNK_BYTES: 64 * 1024,
}));

const LEGACY_ARCHIVE_VECTOR =
  "c4ngYNjAyMDgwAABNowQOgDKL4DylzBDaB4GVLDxx1unp0Iyi37dRKcEOb/r9zDBeBbbeAIiHX+9PR1rVfwifgeSygz/PduUoFRA8Q9/kODlF3479mAxU0imI6D8RSpC8EPxS/9NMunr14hvFdrG8evSC1cMt3wofnR6xxyshmGhJLZxBpSKb3L35AhIfoGuZOOW0uM3787yVp1qUntYSMaDQZqbKyDvR1XXGfGX20Oi/7lrLplX4vnz4iV+nfef2M3bvWqYDXx/6z/efu9TZd6F83xRG42/XzgrPX95ztI1YQvEPuQsV761y/lDznKmvdHTLhoYfT/PF/bBVURr8mquUrlP7u+CLrdV5mn2z1b74Pu7ddaxH9OuLu/tCxVfkMP0tVricEPO8tYn8wo8X169xK/PlSqzfNnk2Wof/ORal0xjvGoAVan0/Vhk+Zqf19tBRudt8pvBF/bDuum26wtmTetWu6gKkAMhRit9nXUu7EPOcl7N1GMfcpa3g925vP18t8rSNcvB2nNgSiA8OAXyZs7SSWyREEGQW9ZfeBUEV/Ly6iX2BQaeOatNClISrLcfXnTMXaX6WkCX4SbzcOnj69mW5ckpz12yJubIWa6Af5MmHzle5xu99lGq0LqCsoeNfO+Ub7i+cKyZL/Y6ztk/lvVayUk5h49H2CvLJlwteRNh0LtK3bhL1TGs6MPmuUef/JK/VHEvM+2qx57b1jv/VSvsYjzfmP1t07LOW43LAQ==";

function companion_of(version: number): Buffer | undefined {
  const type = ({ 200: "F1", 1000: "A0", 1010: "A1", 1020: "A2" } as Record<number, string>)[
    version
  ];
  const vector = wolf_vectors.keys.find((k) => k.type === type);
  return vector ? Buffer.from(vector.key, "hex") : undefined;
}

async function read_all(
  archive: Awaited<ReturnType<typeof read_wolf_archive>>,
  name: string,
): Promise<Buffer> {
  const member = archive.members.find((m) => m.name === name)!;
  const parts: Buffer[] = [];
  for await (const chunk of archive.chunks(member)) parts.push(chunk);
  return Buffer.concat(parts);
}

it("各版本归档支持多种压缩、跨 IO 块、空/小归档、嵌套日文与配套密钥校验", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-archive-"));
  const file = path.join(temp.path, "Data.wolf");

  // 经典版本覆盖所有压缩组合与空目录。
  const classic = new Map([
    ["日本語/確認.txt", Buffer.from("繰り返す原文".repeat(900))],
    ["empty.bin", Buffer.alloc(0)],
    ["short.bin", Buffer.from([1, 2, 3])],
  ]);
  for (const version of [0, 300, 314, 331, 350]) {
    for (const compression of [undefined, "lz", "huffman", "both", "partial"] as const) {
      fs.writeFileSync(
        file,
        await wolf_archive_fixture(classic, version, {
          ...(compression ? { compression } : {}),
          empty_directory: true,
        }),
      );
      await using h = await fs.promises.open(file, "r");
      const archive = await read_wolf_archive(h);
      expect(archive.version).toBe(version);
      expect(archive.directories.toSorted()).toEqual(["Empty", "日本語"]);
      for (const [name, expected] of classic)
        expect((await read_all(archive, name)).equals(expected), name).toBe(true);
    }
  }

  // 跨 IO 块压缩（lz/partial）及新增 marker（100/200/1000/1010/1020）+ 错密钥拒绝 + 空/单字节小归档。
  const large = Buffer.alloc(BINARY_IO_CHUNK_BYTES + 31).fill(
    Buffer.from(Array.from({ length: 251 }, (_, i) => i)),
  );
  for (const compression of ["lz", "partial"] as const) {
    fs.writeFileSync(
      file,
      await wolf_archive_fixture(new Map([["large.bin", large]]), 350, { compression }),
    );
    await using h = await fs.promises.open(file, "r");
    expect((await read_all(await read_wolf_archive(h), "large.bin")).equals(large)).toBe(true);
  }

  const marker_files = new Map([
    ["nested/file.bin", large],
    ["empty.bin", Buffer.alloc(0)],
  ]);
  for (const version of [100, 200, 1000, 1010, 1020]) {
    const companion = companion_of(version);
    fs.writeFileSync(
      file,
      await wolf_archive_fixture(marker_files, version, companion ? { companion } : {}),
    );
    await using h = await fs.promises.open(file, "r");
    const archive = await read_wolf_archive(h, undefined, async () => companion!);
    expect(archive.version).toBe(version);
    for (const [name, expected] of marker_files)
      expect((await read_all(archive, name)).equals(expected)).toBe(true);
    if (companion) {
      await expect(
        read_wolf_archive(h, undefined, async () => Buffer.alloc(companion.length, 23)),
      ).rejects.toThrow();
    }
  }

  for (const version of [331, 350, 1010, 1020]) {
    const companion = companion_of(version);
    for (const files of [new Map<string, Buffer>(), new Map([["a", Buffer.from("x")]])]) {
      fs.writeFileSync(
        file,
        await wolf_archive_fixture(files, version, companion ? { companion } : {}),
      );
      await using h = await fs.promises.open(file, "r");
      const archive = await read_wolf_archive(h, undefined, async () => companion!);
      expect(archive.members).toHaveLength(files.size);
    }
  }
});

it("独立打包器参考向量（含 v2.225 与各 crypt marker）完整解码", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-vectors-"));
  const file = path.join(temp.path, "ref.wolf");

  fs.writeFileSync(file, wolf_vector(LEGACY_ARCHIVE_VECTOR));
  await using h0 = await fs.promises.open(file, "r");
  const legacy = await read_wolf_archive(h0);
  expect(legacy.version).toBe(0);
  expect((await read_all(legacy, "日本語/確認.txt")).toString("utf8")).toBe("WOLF v2.225 独立向量");
  expect((await read_all(legacy, "empty.bin")).length).toBe(0);

  const payload = Buffer.alloc(1024 * 1024 + 317);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + (i >>> 8)) % 251;
  const expected = new Map([
    ["nested/payload.bin", payload],
    ["a", Buffer.from("short key path")],
    ["empty.bin", Buffer.alloc(0)],
    ["short.txt", Buffer.from("independent-reference archive payload")],
  ]);
  for (const { marker, input } of wolf_vectors.archives) {
    fs.writeFileSync(file, wolf_vector(input));
    await using h = await fs.promises.open(file, "r");
    const archive = await read_wolf_archive(h, undefined, async () => companion_of(marker)!);
    expect(archive.directories.toSorted()).toEqual(["empty-directory", "nested"]);
    expect(archive.members.map((m) => m.name).sort()).toEqual([...expected.keys()].sort());
    for (const [name, bytes] of expected)
      expect((await read_all(archive, name)).equals(bytes), `${marker}:${name}`).toBe(true);
  }
});

it("损坏目录的截断、越界、循环、重复目标和路径穿越在展开前拒绝", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-invalid-"));
  const valid = await wolf_archive_fixture(
    new Map([
      ["a/file", Buffer.from("x")],
      ["b", Buffer.from("y")],
    ]),
    300,
    { clear: true },
  );
  const directory = Number(valid.readBigUInt64LE(16));
  const table = directory + Number(valid.readBigUInt64LE(24));
  const mutations: Array<(b: Buffer) => Buffer> = [
    (b) => b.subarray(0, -1),
    (b) => (b.writeBigUInt64LE(0xffffffffffffffen, 16), b),
    (b) => (b.writeBigUInt64LE(0n, table + 40), b),
    (b) => (b.writeBigUInt64LE(b.readBigUInt64LE(table), table + 72), b),
    (b) => ((b[directory + 8] = 47), b),
  ];
  const file = path.join(temp.path, "bad.wolf");
  for (const mutate of mutations) {
    fs.writeFileSync(file, mutate(Buffer.from(valid)));
    await using h = await fs.promises.open(file, "r");
    await expect(read_wolf_archive(h)).rejects.toThrow();
  }
});
