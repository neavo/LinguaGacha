import { describe, expect, it } from "vitest";
import { read_item_source_text_parts, read_item_translation_text_parts } from "../item-text";
import {
  compile_glossary,
  evaluate_glossary_applications,
  match_glossary_source,
  resolve_glossary_application_state,
  type GlossaryEntry,
} from "./glossary";

const entries: GlossaryEntry[] = [
  { entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: true },
  { entry_id: "name", src: "Alice", dst: "爱丽丝", info: "角色", case_sensitive: false },
  { entry_id: "empty", src: "MP", dst: "   ", info: "", case_sensitive: false },
  { entry_id: "duplicate", src: "HP", dst: "体力", info: "", case_sensitive: true },
];

describe("共享术语领域规则", () => {
  it("按字段独立匹配、同字段去重并保留多条目身份，不跨字段拼接", () => {
    const compiled = compile_glossary(entries);
    const matches = match_glossary_source(
      compiled,
      read_item_source_text_parts({ src: "ＨＰ HP", name_src: "ALICE" }),
    );
    expect(matches.map(({ entry, fields }) => ({ entry_id: entry.entry_id, fields }))).toEqual([
      { entry_id: "hp", fields: [{ source_field: "src", target_field: "dst" }] },
      { entry_id: "name", fields: [{ source_field: "name_src", target_field: "name_dst" }] },
      { entry_id: "duplicate", fields: [{ source_field: "src", target_field: "dst" }] },
    ]);

    expect(
      match_glossary_source(
        compile_glossary([
          { entry_id: "s", src: "hello", dst: "你好", info: "", case_sensitive: false },
        ]),
        [
          { field: "src", text: "hel" },
          { field: "name_src", text: "lo" },
        ],
      ),
    ).toEqual([]);
    expect(resolve_glossary_application_state([])).toBe("none");
  });

  it("按对应目标字段和 Unicode 大小写语义求值，空 dst 不报警，同目标文本保持独立身份", () => {
    const compiled = compile_glossary(entries);
    const matches = match_glossary_source(
      compiled,
      read_item_source_text_parts({ src: "HP MP", name_src: "Alice" }),
    );
    const apps = evaluate_glossary_applications(
      compiled,
      matches,
      read_item_translation_text_parts({ dst: "生命值 爱丽丝", name_dst: "未翻译" }),
    );
    expect(apps.map(({ entry_id, fields }) => ({ entry_id, fields }))).toEqual([
      { entry_id: "hp", fields: [{ source_field: "src", target_field: "dst", applied: true }] },
      {
        entry_id: "name",
        fields: [{ source_field: "name_src", target_field: "name_dst", applied: false }],
      },
      {
        entry_id: "duplicate",
        fields: [{ source_field: "src", target_field: "dst", applied: false }],
      },
    ]);
    expect(resolve_glossary_application_state(apps)).toBe("partial");

    // 目标字段复用 NFKC + 大小写语义，并允许多个术语共享同一目标译文。
    const unicode = compile_glossary([
      { entry_id: "wide", src: "JK", dst: "JK", info: "", case_sensitive: true },
      { entry_id: "folded", src: "HP", dst: "HP", info: "", case_sensitive: false },
      { entry_id: "same-a", src: "A", dst: "X", info: "", case_sensitive: true },
      { entry_id: "same-b", src: "B", dst: "X", info: "", case_sensitive: true },
    ]);
    const u_matches = match_glossary_source(
      unicode,
      read_item_source_text_parts({ src: "ＪＫ hp A B" }),
    );
    expect(
      evaluate_glossary_applications(
        unicode,
        u_matches,
        read_item_translation_text_parts({ dst: "ｊｋ ｈｐ X" }),
      ).map(({ entry_id, fields }) => [entry_id, fields[0]?.applied]),
    ).toEqual([
      ["wide", false],
      ["folded", true],
      ["same-a", true],
      ["same-b", true],
    ]);
  });
});
