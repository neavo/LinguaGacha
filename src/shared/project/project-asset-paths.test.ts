import { expect, it } from "vitest";
import {
  assert_source_file_paths,
  collect_source_file_path_conflicts,
  describe_source_file_path_conflicts,
  ProjectAssetPathIndex,
  source_file_output_path,
} from "./project-asset-paths";

it("资产索引拒绝目录/大小写/斜杠冲突，允许同级相似前缀", () => {
  for (const pair of [
    ["game", "game/readme.txt"],
    ["game/readme.txt", "game"],
    ["GAME", "game\\data\\Actors.json"],
    ["game//readme.txt", "GAME\\readme.txt"],
  ]) {
    const index = new ProjectAssetPathIndex();
    expect(() => pair.forEach((p) => index.add(p))).toThrow();
  }
  const ok = new ProjectAssetPathIndex();
  expect(() =>
    ["game/a.txt", "game/b.txt", "game2", " game"].forEach((p) => ok.add(p)),
  ).not.toThrow();
});

it("按资产类型推导译文输出路径，拒绝非法名称与不匹配后缀", () => {
  for (const [file, type, expected] of [
    ["我的游戏.zip", "RPGMAKER_MV_MZ", "我的游戏"],
    ["我的游戏.godot", "GODOT", "我的游戏"],
    ["game.rpgmaker", "RPGMAKER_RGSS", "game"],
    ["game.wolfrpg", "WOLFRPG", "game"],
    ["folder\\game.zip.zip", "RPGMAKER_MV_MZ", "folder/game.zip"],
    ["game.zip", "TXT", "game.zip"],
  ] as const) {
    expect(source_file_output_path(file, type)).toBe(expected);
  }
  for (const bad of ["game", ".zip", "../game.zip", "game:stream.zip", "CON.zip"]) {
    expect(() => source_file_output_path(bad, "RPGMAKER_MV_MZ")).toThrow();
  }
  for (const [file, type] of [
    ["game.rpgmaker", "GODOT"],
    ["game.godot", "RPGMAKER_MV_MZ"],
    ["game.wolfrpg", "RPGMAKER_RGSS"],
    [".godot", "GODOT"],
  ] as const) {
    expect(() => source_file_output_path(file, type)).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  }
});

it("一次列出全部资产与输出路径冲突，同名替换要求同一资产及输出", () => {
  for (const conflict_path of ["game/readme.txt", "GAME", "game.zip/child.txt"]) {
    expect(() =>
      assert_source_file_paths([
        { path: "game.zip", file_type: "RPGMAKER_RGSS" },
        { path: conflict_path, file_type: "TXT" },
      ]),
    ).toThrow();
  }

  const existing = [{ file_path: "game.zip", file_type: "GODOT" }];
  expect(
    collect_source_file_path_conflicts([{ file_path: "GAME.zip", file_type: "GODOT" }], {
      existing,
      allow_replacement: true,
    }),
  ).toEqual([]);

  const { conflicts } = describe_source_file_path_conflicts(
    collect_source_file_path_conflicts(
      [
        { file_path: "game.godot", file_type: "GODOT", source_path: "a/game" },
        { file_path: "GAME.zip", file_type: "TXT", source_path: "a/game.zip" },
        { file_path: "tl/Script.rpy", source_path: "a/Script.rpy" },
        { file_path: "TL\\script.rpy", source_path: "b/script.rpy" },
      ],
      { existing, allow_replacement: true },
    ),
  );
  expect(Object.fromEntries(conflicts.map((c) => [c.conflict, c.files]))).toEqual({
    "game.zip": ["a/game.zip", "game.zip"],
    game: ["a/game", "game.zip"],
    "tl/script.rpy": ["a/Script.rpy", "b/script.rpy"],
  });
});
