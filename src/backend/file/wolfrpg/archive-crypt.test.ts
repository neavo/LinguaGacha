import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import {
  aes_keys,
  classify_wolf_archive,
  derive_archive_key,
  generate_key,
  type WolfKeyType,
} from "./archive-crypt";
import { aes_ctr } from "./crypt";

it("归档头分类拒绝不支持版本，密钥派生与 AES-CTR 匹配全部独立参考向量", async () => {
  for (const [dx_version, marker] of [
    [6, 0],
    [8, 65535],
  ] as const) {
    const header = Buffer.alloc(64);
    header.writeUInt16LE(0x5844);
    header.writeUInt16LE(dx_version, 2);
    header.writeUInt16LE(marker, 46);
    expect(() => classify_wolf_archive(header)).toThrow(
      "Unsupported WOLF archive: crypt=" + marker,
    );
  }

  for (const { type, input, key } of wolf_vectors.keys) {
    expect(
      (await derive_archive_key(wolf_vector(input), type as WolfKeyType)).equals(
        Buffer.from(key, "hex"),
      ),
    ).toBe(true);
    await expect(
      derive_archive_key(wolf_vector(input).subarray(0, 20), type as WolfKeyType),
    ).rejects.toThrow();
  }

  const pw = Uint8Array.from({ length: 15 }, (_, i) => i + 1);
  for (const { version, key, output } of wolf_vectors.archiveKeys) {
    const bytes = Buffer.from(key, "hex");
    const tail = bytes.subarray(bytes.indexOf(0) + 1);
    const aes = aes_keys(pw, version, tail);
    expect(
      Buffer.concat([generate_key(pw, false, version, undefined, tail), aes.key, aes.iv]).equals(
        wolf_vector(output),
      ),
    ).toBe(true);
  }

  for (const [version, expected] of [
    [
      331,
      [
        "634ac6a20d7604bfe4ab7fa6129fc2568cdf45b838af69869e3c7a048a13d73d",
        "656c36fb48196674ccbdd752b98f801f16205fc9f85255b66f64f5397f11802f",
        "9a2ca7c31fe4b4023615b6f824306f054635161da5ebf41851f44c546fbfd335",
        "5b1e370e2a9b92ac3a57aa94a86984d8321c001cda00f1125252ef19bac98a06",
      ],
    ],
    [
      350,
      [
        "a63e50f4ef530766a59570ddf6da1b4fb6a57510afaca18945d5109029dca267",
        "a74b59b32f423d785ae75f251b375352bc2f7e41749b2c0dccc5f120670b0b76",
        "008e674fbbe517738fb0e2e618db14c82e8c45d9bb590d33477c0c09c3cd5c96",
        "33e20de2cff6238dfedc4e77df8525cf2900234bb8b1b7e88d3c6ed35623e73f",
      ],
    ],
  ] as const) {
    const values = [
      generate_key(pw, false, version),
      generate_key(pw, true, version),
      aes_keys(pw, version).key,
      await aes_ctr(Buffer.alloc(128, 42), aes_keys(pw, version), 2),
    ];
    expect(values.map((b) => createHash("sha256").update(b).digest("hex"))).toEqual(expected);
  }
});
