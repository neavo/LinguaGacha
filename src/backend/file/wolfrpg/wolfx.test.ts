import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { BINARY_IO_CHUNK_BYTES } from "../shared/binary";
import { create_wolfx_candidates, type WolfXCandidates } from "./key-collector";
import { encode_wolfx_key, match_wolfx, write_wolfx_plaintext } from "./wolfx";

async function decode(
  dir: string,
  bytes: Buffer,
  candidates: WolfXCandidates,
): Promise<Buffer | null> {
  const input_path = path.join(dir, "in");
  const output_path = path.join(dir, "out");
  fs.writeFileSync(input_path, bytes);
  await using input = await fs.promises.open(input_path, "r");
  await using output = await fs.promises.open(output_path, "w");
  const { match } = await match_wolfx(input, candidates);
  if (!match) return null;
  await write_wolfx_plaintext(input, output, match);
  return fs.readFileSync(output_path);
}

it("全部固定向量解码、CESU-8 编码、变量隔离、等效合并与异文歧义/畸形拒绝", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolfx-"));
  for (const vector of wolf_vectors.wolfx) {
    const candidates = create_wolfx_candidates();
    candidates.masters.add(vector.key);
    candidates.strings.set(vector.string_id, new Set([vector.string]));
    candidates.integers.set(vector.integer_id, new Set([vector.integer >>> 0]));
    expect(
      (await decode(temp.path, wolf_vector(vector.input), candidates))!.equals(
        wolf_vector(vector.output),
      ),
      vector.name,
    ).toBe(true);
  }

  expect(encode_wolfx_key("🔑").toString("hex")).toBe("eda0bdedb491");
  const str_vec = wolf_vectors.wolfx.find((v) => v.name === "string")!;
  const wrong_id = create_wolfx_candidates();
  wrong_id.strings.set(str_vec.string_id + 1, new Set([str_vec.string]));
  expect(await decode(temp.path, wolf_vector(str_vec.input), wrong_id)).toBeNull();
  await expect(decode(temp.path, Buffer.from("WOLFX"), wrong_id)).rejects.toThrow("Truncated");
  await expect(decode(temp.path, Buffer.alloc(1024), wrong_id)).rejects.toThrow("header");

  const amb = create_wolfx_candidates();
  amb.strings.set(1, new Set(wolf_vectors.ambiguity));
  const eq_vec = wolf_vectors.wolfx.find((v) => v.name === "equivalent")!;
  const amb_vec = wolf_vectors.wolfx.find((v) => v.name === "ambiguous")!;
  expect(
    (await decode(temp.path, wolf_vector(eq_vec.input), amb))!.equals(wolf_vector(eq_vec.output)),
  ).toBe(true);
  await expect(decode(temp.path, wolf_vector(amb_vec.input), amb)).rejects.toThrow(
    "Ambiguous WOLFX plaintext",
  );
});

it("大载荷跨 IO 块按偏移推进密钥流，块内取消不落盘未完成块", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolfx-block-"));
  const stream = Uint8Array.from({ length: 256 }, (_, i) => (i * 73) % 256);
  const offset = 37;
  const expected = Buffer.alloc(BINARY_IO_CHUNK_BYTES + 19).fill(
    Buffer.from(Array.from({ length: 251 }, (_, i) => i)),
  );
  const encoded = Buffer.from(expected.map((b, i) => b ^ stream[(offset + i - 10) % 256]!));
  const src = path.join(temp.path, "in");
  const dst = path.join(temp.path, "out");
  fs.writeFileSync(src, Buffer.concat([Buffer.alloc(offset), encoded]));

  {
    await using input = await fs.promises.open(src, "r");
    await using output = await fs.promises.open(dst, "w");
    await write_wolfx_plaintext(input, output, { offset, length: expected.length, stream });
    expect(fs.readFileSync(dst).equals(expected)).toBe(true);
  }
  {
    await using input = await fs.promises.open(src, "r");
    await using output = await fs.promises.open(dst, "w");
    const controller = new AbortController();
    const read = input.read.bind(input);
    Object.assign(input, {
      read: async (b: Buffer, o: number, l: number, p: number) => {
        const res = await read(b, o, l, p);
        setImmediate(() => setImmediate(() => controller.abort(new Error("cancel computation"))));
        return res;
      },
    });
    await expect(
      write_wolfx_plaintext(
        input,
        output,
        { offset, length: BINARY_IO_CHUNK_BYTES, stream },
        controller.signal,
      ),
    ).rejects.toThrow("cancel computation");
    expect(fs.statSync(dst).size).toBe(0);
  }
});
