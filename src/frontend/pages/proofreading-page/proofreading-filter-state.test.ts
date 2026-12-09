import { describe, expect, it } from "vitest";
import {
  build_filter_signature,
  create_default_proofreading_filter_selection,
  materialize_proofreading_filters,
  resolve_proofreading_filter_selection_from_filters,
} from "@frontend/pages/proofreading-page/proofreading-filter-state";
import type { ProofreadingFilterOptions } from "@shared/proofreading/proofreading-types";

function make_filters(patch: Partial<ProofreadingFilterOptions> = {}): ProofreadingFilterOptions {
  return {
    outcomes: ["NO_WARNING", "GLOSSARY", "NONE", "PROCESSED"],
    files: { mode: "selected", values: [{ file_path: "chapter01.txt", internal_file_path: null }] },
    glossary_entry_ids: [],
    include_without_glossary_miss: true,
    ...patch,
  };
}

describe("proofreading-filter-state", () => {
  it("未改动的默认筛选继续跟随新默认值，显式清空术语保留空选择，集合顺序变化不固化意图", () => {
    const defaults = make_filters({
      glossary_entry_ids: ["magic"],
      outcomes: ["NONE", "PROCESSED"],
    });
    const default_sel = resolve_proofreading_filter_selection_from_filters({
      file_selection: { mode: "default" },
      filters: make_filters({ glossary_entry_ids: ["magic"], outcomes: ["PROCESSED", "NONE"] }),
      default_filters: defaults,
    });
    expect(default_sel.glossary_entry_ids).toEqual({ mode: "default" });
    expect(default_sel.outcomes).toEqual({ mode: "default" });
    expect(
      materialize_proofreading_filters(
        default_sel,
        make_filters({ glossary_entry_ids: ["magic", "kingdom"] }),
      ).glossary_entry_ids,
    ).toEqual(["magic", "kingdom"]);

    const empty_sel = resolve_proofreading_filter_selection_from_filters({
      file_selection: { mode: "default" },
      filters: make_filters({ glossary_entry_ids: [] }),
      default_filters: defaults,
    });
    expect(empty_sel.glossary_entry_ids).toEqual({ mode: "selected", values: [] });
    expect(
      materialize_proofreading_filters(
        empty_sel,
        make_filters({ glossary_entry_ids: ["magic", "kingdom"] }),
      ).glossary_entry_ids,
    ).toEqual([]);
  });

  it("默认文件范围保持紧凑，查询签名按完整内部身份与集合语义比较", () => {
    const defaults = make_filters();
    expect(
      materialize_proofreading_filters(
        create_default_proofreading_filter_selection(defaults),
        defaults,
      ).files,
    ).toEqual({ mode: "default" });

    const first = { file_path: "book.epub", internal_file_path: "Text/01.xhtml" };
    const second = { file_path: "book.epub", internal_file_path: "Text/02.xhtml" };
    const sig = (values: (typeof first)[]) =>
      build_filter_signature(make_filters({ files: { mode: "selected", values } }));

    expect(sig([first, second])).toBe(sig([second, first]));
    expect(sig([first])).not.toBe(sig([second]));
    expect(sig([])).not.toBe(build_filter_signature(make_filters({ files: { mode: "default" } })));
  });
});
