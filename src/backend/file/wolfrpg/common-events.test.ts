import { expect, it } from "vitest";
import { wolf_common, wolf_literal } from "../../../test/wolf-fixture";
import { assert_wolf_roundtrip } from "../../../test/wolf-roundtrip";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { encode_wolf_string, normalize_wolf_descriptions } from "./binary";
import { read_wolf_common } from "./common-events";

it("公共事件各版本往返保留未改字节，拒绝截断与未知标记", () => {
  for (const version of [0x90, 0x91, 0xc9, 0x93, 0xcc]) {
    const doc = assert_wolf_roundtrip(wolf_common(version), read_wolf_common);
    expect(doc.slots[0]!.location).toEqual({ kind: "common_name", event: 0 });
  }
  expect(() => read_wolf_common(wolf_common().subarray(0, -1))).toThrow();
  const bad = wolf_common();
  bad[10] = 0x8f;
  expect(() => read_wolf_common(bad)).toThrow("marker");
});

it("公共事件（含 0xcc 压缩）只清理第二个说明字段并仅在变化时重压", () => {
  const doc = read_wolf_common(wolf_vector(wolf_vectors.descriptions.common));
  const field = doc.descriptions![0]!;
  expect(doc.details.events[0]!.description).toBe("保護\u0001\0\u001f説明\n");
  const clean = normalize_wolf_descriptions(doc);
  expect(
    Buffer.from(clean).equals(
      Buffer.concat([
        doc.bytes.subarray(0, field.start),
        encode_wolf_string("保護説明\n", doc.utf8),
        doc.bytes.subarray(field.end),
      ]),
    ),
  ).toBe(true);

  const comp = read_wolf_common(wolf_common(0xcc));
  const cfield = comp.descriptions![0]!;
  const bytes = Buffer.concat([
    comp.bytes.subarray(0, cfield.start),
    encode_wolf_string("说明\t\n\r", true),
    comp.bytes.subarray(cfield.end),
  ]);
  const body = bytes.subarray(11);
  const packed = wolf_literal(body);
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(body.length);
  sizes.writeUInt32LE(packed.length, 4);
  const normalized = read_wolf_common(
    normalize_wolf_descriptions(
      read_wolf_common(Buffer.concat([bytes.subarray(0, 11), sizes, packed])),
    ),
  );
  expect(normalized.details).toMatchObject({
    version: 0xcc,
    events: [{ description: "说明\n\r" }],
  });
  expect(normalize_wolf_descriptions(normalized)).toBe(normalized.original);
});
