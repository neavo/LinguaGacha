import { Shrink } from "lucide-react";
import { describe, expect, it } from "vitest";
import { create_agent_skill_display_descriptions } from "@shared/agent";
import type { AgentFileCandidate } from "@shared/agent-reference";
import { create_agent_mention_candidates } from "./agent-mention";

const skills = [
  {
    name: "glossary-review",
    displayDescriptions: create_agent_skill_display_descriptions("审校术语", {
      "en-US": "Review glossary",
      "ja-JP": "用語を校正",
    }),
  },
];

const instructions = [
  {
    id: "compact_context" as const,
    icon: Shrink,
    title: "压缩上下文",
    description: "",
    disabled: false,
    execute: () => undefined,
  },
];

describe("Agent mention 菜单候选", () => {
  it("无筛选只取前三个工作区文件，搜索遍历全量文件并生成对应来源引用", () => {
    const default_files: AgentFileCandidate[] = [
      { kind: "upload", path: "uploads/first.txt", size: 10 },
      { kind: "workspace", path: "z.txt", count: 1 },
      { kind: "workspace", path: "a.txt", count: 1 },
      { kind: "workspace", path: "b.txt", count: 1 },
      { kind: "workspace", path: "c.txt", count: 1 },
    ];
    expect(
      create_agent_mention_candidates({
        locale: "zh-CN",
        query: " \t ",
        skills: [],
        instructions: [],
        files: default_files,
      }).files.map((f) => f.title),
    ).toEqual(["z.txt", "a.txt", "b.txt"]);

    const many: AgentFileCandidate[] = Array.from({ length: 60 }, (_, i) => ({
      kind: "workspace",
      path: `chapter-${i}.txt`,
      count: 1,
    }));
    const full_search = create_agent_mention_candidates({
      locale: "zh-CN",
      query: "chapter",
      skills: [],
      instructions: [],
      files: many,
    });
    expect(full_search.files.length).toBeLessThan(many.length);
    expect(
      create_agent_mention_candidates({
        locale: "zh-CN",
        query: "chapter-59",
        skills: [],
        instructions: [],
        files: many,
      }).files,
    ).toMatchObject([{ title: "chapter-59.txt" }]);

    const typed = create_agent_mention_candidates({
      locale: "zh-CN",
      query: "资料 设定",
      skills: [],
      instructions: [],
      files: [
        { kind: "workspace", path: "资料/设定.xlsx", count: 3 },
        { kind: "upload", path: "uploads/资料_设定.xlsx", size: 128 },
      ],
    });
    expect(typed.files.map((f) => (f.kind === "instruction" ? "" : f.insertText))).toEqual([
      '@workspace_file("资料/设定.xlsx")',
      '@upload_file("uploads/资料_设定.xlsx")',
    ]);
  });

  it("按本地化技能描述、指令标题与稳定指令名筛选，未命中返回空", () => {
    expect(
      create_agent_mention_candidates({ locale: "ja-JP", query: "用語", skills, instructions: [] })
        .skills,
    ).toMatchObject([{ title: "glossary-review", description: "用語を校正" }]);
    expect(
      create_agent_mention_candidates({ locale: "zh-CN", query: "压缩", skills, instructions })
        .instructions,
    ).toHaveLength(1);
    expect(
      create_agent_mention_candidates({ locale: "zh-CN", query: "compact", skills, instructions })
        .instructions,
    ).toHaveLength(1);
    expect(
      create_agent_mention_candidates({ locale: "zh-CN", query: "missing", skills, instructions }),
    ).toEqual({ skills: [], files: [], instructions: [] });
  });
});
