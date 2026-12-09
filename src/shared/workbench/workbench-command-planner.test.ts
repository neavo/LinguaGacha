import { describe, expect, it } from "vitest";
import {
  create_workbench_delete_files_plan,
  create_workbench_import_files_plan,
  create_workbench_reorder_plan,
  create_workbench_reset_file_plan,
  type WorkbenchCommandPlanningState,
} from "./workbench-command-planner";

const state: WorkbenchCommandPlanningState = {
  files: [{ file_path: "old.txt" }, { file_path: "other.txt" }],
  section_revisions: { files: 1, items: 2 },
};

describe("workbench command planner", () => {
  it("重排校验完整文件集合，重置与删除打包对应 revision 锁", () => {
    expect(
      create_workbench_reorder_plan({ state, ordered_file_paths: ["other.txt", "old.txt"] }),
    ).toEqual({
      updatedSections: ["files"],
      requestBody: {
        ordered_file_paths: ["other.txt", "old.txt"],
        expected_section_revisions: { files: 1 },
      },
    });
    expect(() =>
      create_workbench_reorder_plan({ state, ordered_file_paths: ["old.txt"] }),
    ).toThrow();
    expect(() =>
      create_workbench_reorder_plan({ state, ordered_file_paths: ["old.txt", "unknown.txt"] }),
    ).toThrow();

    expect(create_workbench_reset_file_plan({ state, file_path: "old.txt" }).requestBody).toEqual({
      file_paths: ["old.txt"],
      expected_section_revisions: { files: 1, items: 2 },
    });
    expect(
      create_workbench_delete_files_plan({ state, file_paths: ["old.txt"] }).requestBody,
    ).toEqual({
      file_paths: ["old.txt"],
      expected_section_revisions: { files: 1, items: 2 },
    });
  });

  it("导入计划按 skip/replace 过滤冲突文件并使用 preview 的 files_revision", () => {
    const files = [
      { source_path: "E:/demo/new.txt", file_path: "new.txt", conflict: false },
      { source_path: "E:/demo/old-copy.txt", file_path: "old.txt", conflict: true },
    ];
    const skip = create_workbench_import_files_plan({
      state,
      preview: { files, files_revision: 7, contains_game: false },
      conflict_action: "skip",
      inheritance_mode: "inherit",
    });
    expect(skip.requestBody).toEqual({
      files: [{ source_path: "E:/demo/new.txt", file_path: "new.txt" }],
      conflict_action: "skip",
      inheritance_mode: "inherit",
      expected_section_revisions: { files: 7, items: 2 },
    });

    const replace = create_workbench_import_files_plan({
      state,
      preview: { files, files_revision: 7, contains_game: false },
      conflict_action: "replace",
    });
    expect(replace.requestBody.files).toHaveLength(2);
  });
});
