import { describe, expect, it, vi } from "vitest";
import { QualityRule } from "../../domain/quality";
import type { ProjectDatabaseAccess } from "../database/database-operations";
import {
  build_section_revisions_from_meta,
  get_section_revision,
  ProjectDataReader,
} from "./project-data-reader";

function stub_db(overrides: Partial<ProjectDatabaseAccess> = {}): ProjectDatabaseAccess {
  return {
    get_all_meta: () => ({}),
    get_all_items: () => {
      throw new Error("不应扫描全量 items");
    },
    get_all_asset_records: () => [],
    get_asset_count: () => 0,
    get_item_count: () => 0,
    get_items_by_ids: () => [],
    get_rules: () => [],
    get_rule_text: () => "",
    ...overrides,
  } as unknown as ProjectDatabaseAccess;
}

describe("ProjectDataReader", () => {
  it("归一 meta 修订并过滤负值、小数和坏值", () => {
    const meta = {
      "project_runtime_revision.files": -1,
      "project_runtime_revision.items": "9.7",
      "proofreading_revision.proofreading": "6.2",
      "quality_rule_revision.glossary": 2,
      "quality_rule_revision.text_preserve": "5.9",
      "quality_rule_revision.pre_replacement": "坏值",
      "quality_rule_revision.post_replacement": 3,
      "quality_prompt_revision.translation": "8.8",
    };
    expect(get_section_revision(meta, "quality:glossary")).toBe(2);
    expect(get_section_revision(meta, "unknown")).toBe(0);
    expect(build_section_revisions_from_meta(meta)).toEqual({
      knowledge: 0,
      project: 0,
      files: 0,
      items: 9,
      quality: 5,
      prompts: 8,
      proofreading: 6,
    });
  });

  it("质量、提示词与 manifest 聚合读取沿用领域默认值且不扫描全量条目", () => {
    const reader = new ProjectDataReader(
      stub_db({
        get_all_meta: () => ({
          text_preserve_enable: true,
          translation_prompt_enable: true,
          "quality_prompt_revision.translation": 4,
        }),
        get_rule_text: (_p, type) => (type === "translation_prompt" ? "翻译提示词" : ""),
        get_asset_count: () => 2,
        get_item_count: () => 5,
      }),
    );
    const meta = reader.get_all_meta("demo.lg");
    const quality = reader.build_quality_block("demo.lg", meta);
    expect(quality.text_preserve.mode).toBe(QualityRule.from_json("text_preserve").default_mode);
    expect(quality.glossary.enabled).toBe(QualityRule.from_json("glossary").default_enabled);
    expect(reader.build_prompts_block("demo.lg", meta)["translation"]).toEqual({
      revision: 4,
      enabled: true,
      text: "翻译提示词",
    });
    expect(reader.build_manifest("demo.lg")["counts"]).toEqual({ files: 2, items: 5 });
  });

  it("按 id 读取条目返回规范行 DTO", () => {
    const get_items_by_ids = vi.fn(() => [
      {
        id: 2,
        file_path: "chapter02.txt",
        row: 1,
        src: "foo",
        dst: "bar",
        name_src: "Alice",
        name_dst: null,
        extra_field: { note: "keep" },
        tag: "line",
        file_type: "TXT",
        status: "NONE",
      },
    ]);
    const reader = new ProjectDataReader(stub_db({ get_items_by_ids }));
    expect(reader.build_item_records_by_ids("demo.lg", [2, 3])).toMatchObject([
      {
        item_id: 2,
        file_path: "chapter02.txt",
        row_number: 1,
        file_type: "TXT",
        name_src: "Alice",
        extra_field: { note: "keep" },
        tag: "line",
      },
    ]);
    expect(get_items_by_ids).toHaveBeenCalledWith("demo.lg", [2, 3]);
  });
});
