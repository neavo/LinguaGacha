import { expect, it } from "vitest";
import { wolf_map } from "../../../test/wolf-fixture";
import { assert_wolf_roundtrip } from "../../../test/wolf-roundtrip";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { read_wolf_map } from "./map";

it("地图各版本往返保留字节，支持 CP932 0xffffffff 首图块", () => {
  for (const version of [0x64, 0x65, 0x66, 0x67]) {
    expect(assert_wolf_roundtrip(wolf_map(version), read_wolf_map).slots[0]!.location).toEqual({
      kind: "map_name",
      event: 0,
    });
  }
  expect(read_wolf_map(wolf_vector(wolf_vectors.map)).details).toMatchObject({
    width: 1,
    height: 1,
    events: [],
  });
});
