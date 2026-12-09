import { expect, it } from "vitest";
import { wolf_game } from "../../../test/wolf-fixture";
import { assert_wolf_roundtrip } from "../../../test/wolf-roundtrip";
import { read_wolf_game } from "./game-data";

it("游戏设置各版本往返并拒绝未知字符串数量", () => {
  for (const version of [8, 9, 13, 14]) {
    expect(assert_wolf_roundtrip(wolf_game(version), read_wolf_game).slots[0]).toMatchObject({
      text: "主标题",
      usage: "metadata",
    });
  }
  expect(() => read_wolf_game(wolf_game(10))).toThrow("count");
});
