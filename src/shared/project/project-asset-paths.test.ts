import { expect, it } from "vitest";
import {
  assert_source_file_paths,
  collect_source_file_path_conflicts,
  describe_source_file_path_conflicts,
  ProjectAssetPathIndex,
  source_file_output_path,
} from "./project-asset-paths";

it.each([
  ["game", "game/readme.txt"],
  ["game/readme.txt", "game"],
  ["GAME", "game\\data\\Actors.json"],
  ["game//readme.txt", "GAME\\readme.txt"],
])("拒绝不能共同投影的资产集合 %j", (...paths) => {
  const index = new ProjectAssetPathIndex();
  expect(() => paths.forEach((path) => index.add(path))).toThrow();
});

it("共同目录和相似前缀保持独立身份", () => {
  const index = new ProjectAssetPathIndex();
  expect(() =>
    ["game/a.txt", "game/b.txt", "game2", " game"].forEach((path) => index.add(path)),
  ).not.toThrow();
});

it.each([
  ["我的游戏.zip", "RPGMAKER_MV_MZ", "我的游戏"],
  ["我的游戏.godot", "GODOT", "我的游戏"],
  ["game.rpgmaker", "RPGMAKER_MV_MZ", "game"],
  ["game.rpgmaker", "RPGMAKER_RGSS", "game"],
  ["game.wolfrpg", "WOLFRPG", "game"],
  ["game.zip.godot", "GODOT", "game.zip"],
  ["folder\\game.zip.zip", "RPGMAKER_MV_MZ", "folder/game.zip"],
  ["game.zip", "TXT", "game.zip"],
])("译文输出路径只由资产身份和类型决定：%s", (file, type, expected) => {
  expect(source_file_output_path(file, type)).toBe(expected);
});

it.each(["game", ".zip", "folder/.zip", "../game.zip", "game:stream.zip", "game..zip", "CON.zip"])(
  "拒绝非法 RM 身份：%s",
  (file) => {
    expect(() => source_file_output_path(file, "RPGMAKER_MV_MZ")).toThrow();
  },
);

it.each([
  ["game.rpgmaker", "GODOT"],
  ["game.godot", "RPGMAKER_MV_MZ"],
  ["game.wolfrpg", "RPGMAKER_RGSS"],
  ["game.godot", "WOLFRPG"],
  [".godot", "GODOT"],
  ["folder/.rpgmaker", "RPGMAKER_RGSS"],
])("拒绝不匹配的游戏后缀和空名称：%s (%s)", (file, type) => {
  expect(() => source_file_output_path(file, type)).toThrow(
    expect.objectContaining({ code: "request.validation_failed" }),
  );
});

it("同批一次列出全部冲突点及各组的具体来源", () => {
  const entries = [
    { file_path: "game.godot", file_type: "GODOT", source_path: "a/game" },
    { file_path: "game/readme.txt", source_path: "b/game/readme.txt" },
    { file_path: "GAME/sub/note.txt", source_path: "b/game/sub/note.txt" },
    { file_path: "tl/Script.rpy", source_path: "a/Script.rpy" },
    { file_path: "TL\\script.rpy", source_path: "b/script.rpy" },
  ];
  const { conflicts } = describe_source_file_path_conflicts(
    collect_source_file_path_conflicts(entries),
  );
  expect(Object.fromEntries(conflicts.map(({ conflict, files }) => [conflict, files]))).toEqual({
    game: ["a/game", "b/game/readme.txt", "b/game/sub/note.txt"],
    "tl/script.rpy": ["a/Script.rpy", "b/script.rpy"],
  });
});

it.each(["game/readme.txt", "GAME", "game.zip/child.txt"])(
  "资产路径和译文输出路径都拒绝冲突：%s",
  (path) => {
    for (const reverse of [false, true]) {
      const files = [
        { path: "game.zip", file_type: "RPGMAKER_RGSS" },
        { path, file_type: "TXT" },
      ];
      expect(() => assert_source_file_paths(reverse ? files.reverse() : files)).toThrow();
    }
  },
);

it("同名替换要求同一资产及输出，旧后缀仍独占原目录", () => {
  const existing = [{ file_path: "game.zip", file_type: "GODOT" }];
  const replacement = { file_path: "GAME.zip", file_type: "GODOT" };
  expect(
    collect_source_file_path_conflicts([replacement], { existing, allow_replacement: true }),
  ).toEqual([]);
  const { conflicts } = describe_source_file_path_conflicts(
    collect_source_file_path_conflicts(
      [
        { file_path: "game.godot", file_type: "GODOT", source_path: "a/game" },
        { file_path: "GAME.zip", file_type: "TXT", source_path: "a/game.zip" },
      ],
      { existing, allow_replacement: true },
    ),
  );
  expect(conflicts).toEqual([
    { conflict: "game.zip", files: ["a/game.zip", "game.zip"] },
    { conflict: "game", files: ["a/game", "game.zip"] },
  ]);
});
