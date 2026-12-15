import { agent_batch as batch } from "../../test/agent-workspace-fixture";
import { describe, expect, it } from "vitest";
import type { ProjectItemPublicRecord } from "../../domain/item";
import type { JsonRecord } from "../../domain/json";
import type { PromptKind } from "../../domain/prompt";
import type {
  QualityRuleEntry,
  QualityRuleGlossaryEntry,
  QualityRuleKind,
} from "../../domain/quality";
import { AGENT_DOCUMENT_MAX_BYTES } from "../../shared/agent";
import {
  derive_agent_workspace_apply_status,
  project_agent_workspace_item,
  project_agent_workspace_prompt,
  project_agent_workspace_quality_entry,
  project_agent_workspace_quality_rules,
  resolve_agent_workspace_writes,
  type AgentWorkspaceCurrentFacts,
  type AgentWorkspaceIntentBatch,
  type AgentWorkspaceQualityIntents,
  type AgentWorkspaceQualityRulesPatch,
} from "./agent-workspace-write";
import { project_knowledge_fingerprint } from "./project-knowledge";

describe("Agent 工作区对象写入规则", () => {
  it("对象指纹稳定且对业务事实敏感，quality fp 不受 sort 影响，状态按写入与拒绝推导", () => {
    const item = project_agent_workspace_item(create_item(42));
    const entry = quality_entry("A12BC", "姫", { dst: "公主", info: "称谓" });
    const quality = project_agent_workspace_quality_entry("glossary", entry, 2);
    const prompt = project_agent_workspace_prompt("translation", "翻译提示词");

    expect(
      project_agent_workspace_item({ ...create_item(42), name_src: "", name_dst: "" }),
    ).toEqual(item);
    for (const row of [item, quality, prompt]) expect(row["fp"]).toMatch(/^[0-9A-Za-z]{4}$/u);
    expect(project_agent_workspace_item({ ...create_item(42), dst: "王女" })["fp"]).not.toBe(
      item["fp"],
    );
    expect(project_agent_workspace_quality_entry("glossary", entry, 8)["fp"]).toBe(quality["fp"]);
    expect(
      project_agent_workspace_quality_entry("glossary", { ...entry, dst: "王女" }, 2)["fp"],
    ).not.toBe(quality["fp"]);

    expect(derive_agent_workspace_apply_status({}, [])).toBe("unchanged");
    expect(
      derive_agent_workspace_apply_status({}, [
        { scope: "items", op: "update", id: 1, reason: "invalid_change" },
      ]),
    ).toBe("rejected");
    expect(derive_agent_workspace_apply_status({ items: { updated: 1 } }, [])).toBe("applied");
    expect(
      derive_agent_workspace_apply_status({ items: { updated: 1 } }, [
        { scope: "items", op: "update", id: 2, reason: "fp_mismatch" },
      ]),
    ).toBe("partial");
  });

  it("条目更新合并不同字段、拒绝异值冲突，改译名自动完成条目且同值无变化；prompt 异值冲突保留原值", () => {
    const current = create_item(1, { name_src: "姫", name_dst: "现有译名", status: "NONE" });
    const fp = item_fp(current);
    const facts: AgentWorkspaceCurrentFacts = {
      knowledge: null,
      items: [current],
      quality: {},
      prompts: { translation: "旧翻译" },
    };

    expect(
      resolve(
        batch({ items: [{ line: 1, item_id: 1, fp, update: { name_dst: "现有译名" } }] }),
        facts,
      ).itemChanges,
    ).toEqual([]);
    expect(
      resolve(batch({ items: [{ line: 1, item_id: 1, fp, update: { name_dst: "公主" } }] }), facts)
        .itemChanges[0]?.next,
    ).toMatchObject({ dst: "公主", name_dst: "公主", status: "PROCESSED" });

    const merged = resolve(
      batch({
        items: [
          { line: 1, item_id: 1, fp, update: { dst: "译文" } },
          { line: 2, item_id: 1, fp, update: { status: "EXCLUDED" } },
        ],
      }),
      facts,
    );
    expect(merged.itemChanges[0]?.next).toMatchObject({ dst: "译文", status: "EXCLUDED" });

    const tfp = prompt_fp("translation", "旧翻译");
    const conflict = resolve(
      batch({
        items: [
          { line: 1, item_id: 1, fp, update: { dst: "甲" } },
          { line: 2, item_id: 1, fp, update: { dst: "乙" } },
        ],
        prompts: [
          { kind: "translation", line: 3, fp: tfp, text: "新翻译" },
          { kind: "translation", line: 4, fp: tfp, text: "另一个翻译" },
        ],
      }),
      facts,
    );
    expect(conflict.itemChanges).toEqual([]);
    expect(conflict.promptChanges).toEqual([]);
    expect(conflict.rejected).toEqual(
      expect.arrayContaining([
        { scope: "items", op: "update", id: 1, reason: "merge_conflict" },
        { scope: "prompts", op: "update", kind: "translation", reason: "merge_conflict" },
      ]),
    );
  });

  it("知识整篇替换：同值不写入，旧指纹、同批异值和超限均拒绝", () => {
    const fp = project_knowledge_fingerprint("旧");
    const write = (rows: { fp: string; text: string }[], knowledge: string | null = "旧") =>
      resolve(batch({ knowledge: rows.map((row, index) => ({ ...row, line: index + 1 })) }), {
        knowledge,
        items: [],
        quality: {},
        prompts: {},
      });

    expect(
      write([
        { fp, text: "新" },
        { fp, text: "新" },
      ]),
    ).toMatchObject({ knowledgeChange: "新", applied: { knowledge: { updated: 1 } } });
    expect(write([{ fp: project_knowledge_fingerprint(null), text: "首篇" }], null)).toMatchObject({
      knowledgeChange: "首篇",
    });
    expect(write([{ fp, text: "旧" }])).toMatchObject({ knowledgeChange: null, applied: {} });
    for (const [rows, reason] of [
      [[{ fp: "stale", text: "新" }], "fp_mismatch"],
      [
        [
          { fp, text: "甲" },
          { fp, text: "乙" },
        ],
        "merge_conflict",
      ],
      [[{ fp, text: "x".repeat(AGENT_DOCUMENT_MAX_BYTES + 1) }], "invalid_change"],
    ] as const) {
      const result = write([...rows]);
      expect(result.knowledgeChange).toBeNull();
      expect(result.rejected).toEqual([
        expect.objectContaining({ scope: "knowledge", op: "update", line: 1, reason }),
      ]);
    }
  });

  it("同一指纹下合并互补状态，审批排除同值字段，指纹失配或冲突时整组拒绝", () => {
    const current = {
      glossary: true,
      text_preserve: "smart",
      pre_replacement: true,
      post_replacement: true,
      translation_prompt: false,
    } as const;
    const { fp } = project_agent_workspace_quality_rules(current);
    for (const patch of [
      { glossary: false },
      { text_preserve: "custom" as const },
      { pre_replacement: false },
      { post_replacement: false },
      { translation_prompt: true },
    ]) {
      expect(project_agent_workspace_quality_rules({ ...current, ...patch }).fp).not.toBe(fp);
    }
    const facts: AgentWorkspaceCurrentFacts = {
      knowledge: null,
      items: [],
      quality: {},
      prompts: {},
      quality_rules: current,
    };
    const apply = (...updates: AgentWorkspaceQualityRulesPatch[]) =>
      resolve(
        batch({ quality_rules: updates.map((update, i) => ({ line: i + 1, fp, update })) }),
        facts,
      );

    const result = apply({ text_preserve: "custom", glossary: true }, { translation_prompt: true });
    const change = { text_preserve: "custom", translation_prompt: true };
    expect(result.applied).toEqual({ quality_rules: change });
    expect(result.candidates.quality_rules).toEqual([{ line: 1, fp, update: change }]);
    expect(apply({ glossary: true }).applied).toEqual({});
    expect(
      resolve(
        batch({ quality_rules: [{ line: 1, fp: "stale", update: { glossary: false } }] }),
        facts,
      ),
    ).toMatchObject({
      applied: {},
      rejected: [{ scope: "quality_rules", op: "update", line: 1, reason: "fp_mismatch" }],
    });
    const conflict = apply({ glossary: false }, { glossary: true });
    expect(conflict.applied).toEqual({});
    expect(conflict.rejected).toEqual([
      { scope: "quality_rules", op: "update", line: 1, reason: "merge_conflict" },
    ]);
  });

  it("quality 按 sort 稳定插入与移动，普通更新保位，同位置 sort 保持 unchanged", () => {
    const current = [quality_entry("A", "甲"), quality_entry("B", "乙"), quality_entry("C", "丙")];
    const facts = { knowledge: null, items: [], quality: { glossary: current }, prompts: {} };

    const sorted = resolve(
      batch({
        quality: {
          glossary: {
            creates: [quality_create(4, "同位创建", 0), quality_create(5, "尾部", 99)],
            updates: [quality_update(3, "C", quality_fp("glossary", current[2]!), {}, 0)],
            deletes: [],
          },
        },
      }),
      facts,
    );
    expect(sorted.qualityChanges[0]?.entries.map((e) => e["src"])).toEqual([
      "丙",
      "同位创建",
      "甲",
      "乙",
      "尾部",
    ]);

    const fp_b = quality_fp("glossary", current[1]!);
    const keep_pos = resolve(
      batch({
        quality: { glossary: quality_ops([quality_update(1, "B", fp_b, { dst: "新译" })]) },
      }),
      facts,
    );
    expect(keep_pos.qualityChanges[0]?.entries.map((e) => e["entry_id"])).toEqual(["A", "B", "C"]);

    const same_pos = resolve(
      batch({ quality: { glossary: quality_ops([quality_update(1, "B", fp_b, {}, 1)]) } }),
      facts,
    );
    expect(same_pos.applied).toEqual({});
    expect(same_pos.candidates.quality.glossary.updates).toEqual([]);
  });

  it("quality 同条 delete 与 update 冲突时优先删除，同时保留无关 create", () => {
    const current = [quality_entry("A", "甲"), quality_entry("B", "乙")];
    const result = resolve(
      batch({
        quality: {
          glossary: {
            creates: [quality_create(3, "丙", -1)],
            updates: [quality_update(1, "A", quality_fp("glossary", current[0]!), { dst: "新" })],
            deletes: [quality_delete(2, "A", quality_fp("glossary", current[0]!))],
          },
        },
      }),
      { knowledge: null, items: [], quality: { glossary: current }, prompts: {} },
    );
    expect(result.applied.quality?.glossary).toEqual({ created: 1, updated: 0, deleted: 1 });
    expect(result.qualityChanges[0]?.entries.map((e) => e["src"])).toEqual(["乙", "丙"]);
    expect(result.rejected).toContainEqual({
      scope: "quality",
      kind: "glossary",
      op: "update",
      id: "A",
      reason: "merge_conflict",
    });
  });

  it("quality 重复项只拒绝冲突组，被拒绝 delete 引发的重复返回 dependency_conflict", () => {
    const current = [quality_entry("A", "甲"), quality_entry("B", "乙")];
    const dup = resolve(
      batch({
        quality: {
          glossary: {
            creates: [quality_create(1, "甲", -1), quality_create(2, "丙", -1)],
            updates: [],
            deletes: [],
          },
        },
      }),
      { knowledge: null, items: [], quality: { glossary: current }, prompts: {} },
    );
    expect(dup.applied.quality?.glossary?.created).toBe(1);
    expect(dup.rejected).toContainEqual({
      scope: "quality",
      kind: "glossary",
      op: "create",
      src: "甲",
      reason: "invalid_change",
    });

    const dep = resolve(
      batch({
        quality: {
          glossary: {
            creates: [],
            updates: [quality_update(2, "B", quality_fp("glossary", current[1]!), { src: "甲" })],
            deletes: [quality_delete(1, "A", "BAD_fp")],
          },
        },
      }),
      { knowledge: null, items: [], quality: { glossary: current }, prompts: {} },
    );
    expect(dep.applied).toEqual({});
    expect(dep.rejected).toEqual(
      expect.arrayContaining([
        { scope: "quality", kind: "glossary", op: "delete", id: "A", reason: "fp_mismatch" },
        {
          scope: "quality",
          kind: "glossary",
          op: "update",
          id: "B",
          reason: "dependency_conflict",
        },
      ]),
    );
  });
});

function resolve(batch_value: AgentWorkspaceIntentBatch, current: AgentWorkspaceCurrentFacts) {
  return resolve_agent_workspace_writes({ batch: batch_value, current });
}

function create_item(
  item_id: number,
  fields: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord {
  return {
    item_id,
    src: "姫",
    dst: "公主",
    name_src: null,
    name_dst: null,
    file_path: "chapter.txt",
    file_type: "TXT",
    extra_field: "",
    tag: "",
    row_number: 18,
    status: "PROCESSED",
    ...fields,
  };
}

function quality_entry(
  id: string,
  src: string,
  extra: Partial<Pick<QualityRuleGlossaryEntry, "dst" | "info">> = {},
): QualityRuleGlossaryEntry {
  return {
    entry_id: id,
    src,
    dst: extra.dst ?? src,
    info: extra.info ?? "",
    case_sensitive: false,
  };
}

function quality_create(line: number, src: string, sort: number) {
  return {
    line,
    kind: "glossary" as const,
    fields: { src, dst: src, info: "", case_sensitive: false },
    sort,
  };
}

function quality_update(line: number, id: string, fp: string, fields: JsonRecord, sort?: number) {
  return {
    line,
    kind: "glossary" as const,
    id,
    fp,
    fields,
    ...(sort === undefined ? {} : { sort }),
  };
}

function quality_delete(line: number, id: string, fp: string) {
  return { line, kind: "glossary" as const, id, fp };
}

function quality_ops(updates: ReturnType<typeof quality_update>[]): AgentWorkspaceQualityIntents {
  return { creates: [], updates, deletes: [] };
}

function item_fp(item: ProjectItemPublicRecord): string {
  return project_agent_workspace_item(item).fp;
}

function quality_fp(kind: QualityRuleKind, entry: QualityRuleEntry): string {
  return project_agent_workspace_quality_entry(kind, entry, 0).fp;
}

function prompt_fp(kind: PromptKind, text: string): string {
  return project_agent_workspace_prompt(kind, text).fp;
}
