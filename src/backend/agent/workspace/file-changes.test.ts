import { expect, it } from "vitest";
import { AppError } from "../../../shared/error";
import { agent_batch } from "../../../test/agent-workspace-fixture";
import type { ProjectContentService } from "../../project/project-content-service";
import type { ParsedAgentWorkspaceChanges } from "./changes";
import { preview_file_changes } from "./file-changes";

it.each([
  ["mixed", ["invalid_change", "invalid_change"]],
  ["knowledge", ["invalid_change"]],
  ["duplicate", ["merge_conflict", "merge_conflict"]],
  ["duplicate-path", ["merge_conflict", "merge_conflict"]],
  ["source", ["source_failed"]],
  ["orders", ["invalid_change"]],
  ["rename", ["invalid_change"]],
] as const)("文件预演拒绝 %s 并定位冲突记录", async (kind, reasons) => {
  const create = { source_path: "work/input.txt", line: 1 };
  const parsed: ParsedAgentWorkspaceChanges = {
    batch: agent_batch({
      knowledge: kind === "knowledge" ? [{ line: 1, fp: "test", text: "note" }] : [],
      quality_rules: kind === "mixed" ? [{ line: 2, fp: "test", update: { glossary: false } }] : [],
      items: kind === "mixed" ? [{ item_id: 1, fp: "test", line: 1, update: { dst: "译文" } }] : [],
    }),
    files: {
      replaces: [],
      creates:
        kind === "duplicate"
          ? [create, { ...create, line: 2 }]
          : kind === "duplicate-path"
            ? [
                { ...create, file_path: "folder/input.txt" },
                { source_path: "work/other.txt", file_path: "FOLDER\\INPUT.TXT", line: 2 },
              ]
            : [create],
      updates:
        kind === "rename"
          ? [{ file_path: "script.txt", new_file_path: "../bad.txt", line: 1 }]
          : [],
      deletes: [],
    },
    rejected: [],
  };
  const inspect_create: ProjectContentService["inspect_file_create"] = async ({ source_path }) => {
    if (kind === "orders") throw new AppError("request.validation_failed");
    return kind === "source"
      ? []
      : [{ source_path, file_path: "input.txt", source: { kind: "file" } }];
  };
  const result = await preview_file_changes({
    parsed,
    current: [{ path: "script.txt", file_type: "TXT" }],
    stale: false,
    resolve: (source) => source,
    inspect: async () => [],
    inspect_create,
  });
  expect(result.rejected.map((row) => row.reason)).toEqual(reasons);
  expect(result.rejected.map((row) => row.line)).toEqual(reasons.length === 2 ? [1, 2] : [1]);
});
