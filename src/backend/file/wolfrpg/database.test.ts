import { expect, it } from "vitest";
import { wolf_database } from "../../../test/wolf-fixture";
import { assert_wolf_roundtrip } from "../../../test/wolf-roundtrip";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { encode_wolf_string, normalize_wolf_descriptions, replace_wolf_slots } from "./binary";
import { read_wolf_database } from "./database";

it("数据库各版本往返、配对定位与说明清理保留无关字节", () => {
  for (const version of [0xc2, 0xc3, 0xc4]) {
    const { data, project } = wolf_database(version);
    assert_wolf_roundtrip(data, (bytes) => read_wolf_database(project, bytes).data);
  }
  const pair = wolf_database(0xc4, true, true);
  const db = read_wolf_database(pair.project, pair.data);
  expect(db.data.slots[0]).toMatchObject({
    usage: "metadata",
    location: { kind: "database_string", type: 0, record: 0, string: 0 },
  });
  const renamed = replace_wolf_slots(db.project, new Map([[db.project.slots[0]!, "另一个类型"]]));
  expect(read_wolf_database(renamed, pair.data).types[0]!.name).toBe("另一个类型");
  expect(() => read_wolf_database(pair.project.subarray(4), pair.data)).toThrow();

  const v = wolf_vectors.descriptions;
  const data = wolf_vector(v.data);
  const desc_db = read_wolf_database(wolf_vector(v.project), data);
  const field = desc_db.project.descriptions![0]!;
  const result = normalize_wolf_descriptions(desc_db.project);
  expect(
    Buffer.from(result).equals(
      Buffer.concat([
        desc_db.project.bytes.subarray(0, field.start),
        encode_wolf_string("保護説明\n", desc_db.project.utf8),
        desc_db.project.bytes.subarray(field.end),
      ]),
    ),
  ).toBe(true);
  expect(read_wolf_database(result, data).types).toEqual(desc_db.types);
});
