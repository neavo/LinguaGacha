import { describe, expect, it } from "vitest";

import { prepare_quality_statistics_task_input } from "../../../shared/quality/quality-statistics-input";
import { run_quality_rule_statistics_worker_task } from "./quality-rule-statistics-worker-task";

describe("run_quality_rule_statistics_worker_task", () => {
  it("返回 hits/examples/包含父项，可按需跳过父项，且保留原始例句上下文", () => {
    const glossary = prepare_quality_statistics_task_input({
      rule_key: "glossary",
      entries: [
        { entry_id: "hp", src: "HP", dst: "生命值" },
        { entry_id: "max-hp", src: "Max HP", dst: "最大生命值" },
      ],
      items: [
        { src: "HP +10", name_src: "Alice" },
        { src: "Max HP", name_src: "Bob" },
      ],
    });
    expect(
      run_quality_rule_statistics_worker_task({ ...glossary, include_subset_parents: true }),
    ).toEqual({
      entry_ids: ["hp", "max-hp"],
      hits_by_entry_id: { hp: 2, "max-hp": 1 },
      examples_by_entry_id: {
        hp: ["【Alice】HP +10", "【Bob】Max HP"],
        "max-hp": ["【Bob】Max HP"],
      },
      subset_parents_by_entry_id: { hp: ["Max HP"] },
    });

    const source = "正文 [https://example.com/a]";
    for (const [rule_key, entry] of [
      ["text_preserve", { entry_id: "rule", src: "\\[[^\\]]+\\]" }],
      ["pre_replacement", { entry_id: "rule", src: "正文", dst: "文本", regex: false }],
    ] as const) {
      const input = prepare_quality_statistics_task_input({
        rule_key,
        entries: [entry],
        items: [{ src: source }],
      });
      const res = run_quality_rule_statistics_worker_task({
        ...input,
        include_subset_parents: false,
      });
      expect(res).toMatchObject({
        hits_by_entry_id: { rule: 1 },
        examples_by_entry_id: { rule: [source] },
      });
      expect(res).not.toHaveProperty("subset_parents_by_entry_id");
    }
  });
});
