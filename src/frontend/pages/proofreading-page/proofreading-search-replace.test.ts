import { describe, expect, it } from "vitest";
import {
  create_search_pattern,
  find_first_translation_replace,
  matches_translation_replace_target,
} from "./proofreading-search-replace";
import type { ProofreadingItem } from "@shared/proofreading/proofreading-types";

function make_item(overrides: Partial<ProofreadingItem> = {}): ProofreadingItem {
  return {
    item_id: 1,
    file_path: "chapter.txt",
    internal_file_path: null,
    row_number: 1,
    src: "source",
    dst: "正文译文",
    name_src: null,
    name_dst: null,
    status: "NONE",
    warnings: [],
    glossary_applications: [],
    ...overrides,
  };
}

describe("proofreading search replace", () => {
  it("字面量忽略大小写替换首个可见命中，正文无变化时回退正则替换姓名译文并纳入匹配目标", () => {
    const literal = create_search_pattern("Magic", false)!;
    expect(
      find_first_translation_replace({
        item: make_item({ dst: "magic 和 Magic" }),
        search_pattern: literal,
        replacement: "魔法",
        is_regex: false,
      }),
    ).toEqual({ field: "dst", text: "魔法 和 Magic" });

    const regex = create_search_pattern("Name: (.+)", true)!;
    expect(
      find_first_translation_replace({
        item: make_item({ name_dst: "Name: Alice", status: "PROCESSED" }),
        search_pattern: regex,
        replacement: "$1",
        is_regex: true,
      }),
    ).toEqual({ field: "name_dst", text: "Alice" });

    expect(
      matches_translation_replace_target({
        item: make_item({ name_dst: "Alice" }),
        search_pattern: create_search_pattern("Alice", false),
        keyword: "Alice",
      }),
    ).toBe(true);
  });
});
