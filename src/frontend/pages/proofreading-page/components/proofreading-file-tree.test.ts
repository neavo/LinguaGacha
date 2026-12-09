import { expect, it } from "vitest";
import type {
  ProofreadingFile,
  ProofreadingFileSelection,
} from "@shared/proofreading/proofreading-types";
import {
  build_proofreading_file_tree,
  change_proofreading_file_selection,
} from "./proofreading-file-tree";

const files: ProofreadingFile[] = [
  { file_path: "readme.txt", internal_file_path: null, count: 2 },
  { file_path: "game\\intro.rpy", internal_file_path: null, count: 3 },
  { file_path: "game/tl/zh/common.rpy", internal_file_path: null, count: 0 },
  { file_path: "other/common.rpy", internal_file_path: null, count: 5 },
  { file_path: "game/tl/ja/manual.pdf", internal_file_path: null, count: 4 },
];

const select = (paths: string[]): Extract<ProofreadingFileSelection, { mode: "selected" }> => ({
  mode: "selected",
  values: paths.map((file_path) => ({ file_path, internal_file_path: null })),
});

it("多级目录按首现序建树并统计后代，批量勾选不篡改原集合且显式选择不自动纳入新增文件", () => {
  const initial = select(["game\\intro.rpy", "other/common.rpy"]);
  const tree = build_proofreading_file_tree(files, initial, "未分组");
  const game = tree.children[1]!;

  expect(tree).toMatchObject({ file_count: 5, selected_count: 2 });
  expect(game).toMatchObject({
    name: "game",
    file_count: 3,
    selected_count: 1,
    children: [{ name: "intro.rpy" }, { name: "tl", children: [{ name: "zh" }, { name: "ja" }] }],
  });

  const added = change_proofreading_file_selection(files, initial, game, true);
  expect(new Set(added.map((f) => f.file_path))).toEqual(
    new Set([
      "game\\intro.rpy",
      "other/common.rpy",
      "game/tl/zh/common.rpy",
      "game/tl/ja/manual.pdf",
    ]),
  );
  expect(initial.values).toHaveLength(2);
  expect(
    change_proofreading_file_selection(files, { mode: "selected", values: added }, game, false),
  ).toEqual([{ file_path: "other/common.rpy", internal_file_path: null }]);

  const updated = [...files, { file_path: "game/new.txt", internal_file_path: null, count: 1 }];
  expect(
    build_proofreading_file_tree(updated, { mode: "selected", values: added }, "未分组")
      .children[1],
  ).toMatchObject({
    file_count: 4,
    selected_count: 3,
  });
  expect(build_proofreading_file_tree(updated, { mode: "default" }, "未分组").selected_count).toBe(
    6,
  );
  expect(build_proofreading_file_tree([], select([]), "未分组")).toMatchObject({
    file_count: 0,
    selected_count: 0,
    children: [],
  });
});

it("容器按完整身份隔离同名内部目录，未分组与内部文件共同参与容器选择", () => {
  const candidates: ProofreadingFile[] = [
    { file_path: "a.epub", internal_file_path: "data/Actors.json", count: 2 },
    { file_path: "a.epub", internal_file_path: "data/Map.json", count: 1 },
    { file_path: "a.epub", internal_file_path: null, count: 1 },
    { file_path: "b.epub", internal_file_path: "data/Actors.json", count: 4 },
    { file_path: "a.epub/data/Actors.json", internal_file_path: null, count: 1 },
  ];
  const sel: ProofreadingFileSelection = { mode: "selected", values: [candidates[0]!] };
  const tree = build_proofreading_file_tree(candidates, sel, "未分组");
  const first = tree.children[0]!;
  const second = tree.children[1]!;

  expect(first).toMatchObject({
    kind: "container",
    file_count: 3,
    selected_count: 1,
    children: [{ name: "data" }, { name: "未分组", count: 1 }],
  });
  expect(second).toMatchObject({ kind: "container", file_count: 1, selected_count: 0 });
  if (first.kind === "file" || second.kind === "file") throw new Error("缺少容器节点");
  expect(first.children[0]!.key).not.toBe(second.children[0]!.key);

  const values = change_proofreading_file_selection(candidates, sel, first, true);
  expect(values).toEqual(
    candidates
      .slice(0, 3)
      .map(({ file_path, internal_file_path }) => ({ file_path, internal_file_path })),
  );
});
