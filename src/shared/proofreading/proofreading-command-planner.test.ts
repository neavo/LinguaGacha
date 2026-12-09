import { describe, expect, it } from "vitest";

import type { ProjectItemPublicRecord } from "../../domain/item";
import {
  create_apply_item_changes_plan,
  create_clear_translations_plan,
  create_replace_all_plan,
} from "./proofreading-command-planner";

function item(overrides: Partial<ProjectItemPublicRecord>): ProjectItemPublicRecord {
  return {
    item_id: 1,
    src: "",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: 0,
    file_type: "TXT",
    file_path: "",
    status: "NONE",
    ...overrides,
  };
}

describe("proofreading command planner", () => {
  it("批量变更携带 revision 锁，省略无变化提交并尊重显式状态覆盖", () => {
    const snapshot = {
      items: [
        item({ item_id: 1, dst: "旧正文", name_dst: "旧译名", status: "EXCLUDED" }),
        item({ item_id: 2, status: "PROCESSED" }),
      ],
      section_revisions: { items: 4, proofreading: 2 },
    };

    expect(
      create_apply_item_changes_plan({
        snapshot,
        changes: [
          { item_id: 1, dst: "旧正文", name_dst: "旧译名" },
          { item_id: 2, status: "PROCESSED" },
        ],
      }),
    ).toBeNull();

    expect(
      create_apply_item_changes_plan({
        snapshot,
        changes: [
          { item_id: 1, dst: "新正文", name_dst: "新译名", status: "EXCLUDED" },
          { item_id: 2, status: "NONE" },
        ],
      }),
    ).toEqual({
      changed_item_ids: [1, 2],
      request_body: {
        changes: [
          { item_id: 1, dst: "新正文", name_dst: "新译名", status: "EXCLUDED" },
          { item_id: 2, status: "NONE" },
        ],
        expected_section_revisions: { items: 4, proofreading: 2 },
      },
    });
  });

  it("打包全局替换与清空译文命令并保留正则与状态重置意图", () => {
    const snapshot = {
      items: [item({ item_id: 1, dst: "Name: Alice" })],
      section_revisions: { items: 4, proofreading: 2 },
    };
    expect(
      create_replace_all_plan({
        snapshot,
        item_ids: [1],
        search_text: "Name: (.+)",
        replace_text: "$1",
        is_regex: true,
      }),
    ).toMatchObject({
      changed_item_ids: [1],
      request_body: {
        item_ids: [1],
        search_text: "Name: (.+)",
        replace_text: "$1",
        is_regex: true,
      },
    });

    for (const reset_status of [false, true]) {
      expect(
        create_clear_translations_plan({
          section_revisions: { items: 4, proofreading: 2 },
          item_ids: [1],
          reset_status,
        }),
      ).toEqual({
        changed_item_ids: [1],
        request_body: {
          item_ids: [1],
          reset_status,
          expected_section_revisions: { items: 4, proofreading: 2 },
        },
      });
    }
  });
});
