import { agent_batch } from "../../test/agent-workspace-fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { build_project_item_public_record, create_item, type Item } from "../../domain/item";
import { AGENT_DOCUMENT_MAX_BYTES } from "../../shared/agent";
import { ProjectDatabase, ProjectDatabaseAccess } from "../database/database-operations";
import {
  project_agent_workspace_item,
  project_agent_workspace_prompt,
  project_agent_workspace_quality_rules,
} from "./agent-workspace-write";
import type {
  ProjectCommittedChange,
  ProjectCommittedChangeHandler,
} from "./project-committed-change";
import { project_knowledge_fingerprint } from "./project-knowledge";
import { adapt_project_change } from "./project-write-event-adapter";
import { ProjectWriteStore } from "./project-write-store";

function workspace_item_fp(stored: unknown): string {
  return project_agent_workspace_item(build_project_item_public_record(create_item(stored))).fp;
}

describe("ProjectWriteStore", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0)) await fn();
  });

  async function create_store(
    name: string,
    options: { projectEventHandler?: ProjectCommittedChangeHandler; onPublish?: () => void } = {},
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lg-write-${name}-`));
    const project_path = path.join(dir, `${name}.lg`);
    const database = new ProjectDatabase("1.0.0");
    const published: ProjectCommittedChange[] = [];
    await database.create_project(project_path);
    cleanups.push(async () => {
      await database.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return {
      database,
      project_path,
      published,
      store: new ProjectWriteStore(database, options.projectEventHandler ?? vi.fn(), (payload) => {
        options.onPublish?.();
        published.push(payload);
        return adapt_project_change(project_path, payload);
      }),
    };
  }

  async function seed_items(database: ProjectDatabase, project_path: string, duplicate = false) {
    await database.transaction(project_path, (w) => {
      w.add_asset(project_path, "demo.txt", Buffer.from("原文"), "TXT");
      w.set_items(
        project_path,
        duplicate
          ? [
              create_item({ id: 1, src: "同文", file_path: "demo.txt", row: 0 }),
              create_item({ id: 2, src: "同文", file_path: "demo.txt", row: 1 }),
            ]
          : [create_item({ id: 1, src: "原文", name_src: "原名", file_path: "demo.txt", row: 7 })],
      );
    });
  }

  it("知识写入推进独立修订、指纹冲突拒绝，来源路径与资产同事务回滚，超限仍可导入", async () => {
    const { database, project_path, store } = await create_store("knowledge");
    await store.save_knowledge({
      projectPath: project_path,
      fp: project_knowledge_fingerprint(null),
      text: "preserve",
    });
    const req = {
      projectPath: project_path,
      source: "test",
      expectedSectionRevisions: { files: 0 },
      revisionSections: ["files" as const],
      sourceRecord: { paths: ["E:/game"], locale: "en-US" as const },
      creates: [
        {
          kind: "add" as const,
          path: "a.txt",
          fileType: "TXT",
          content: Buffer.from("a"),
          sortOrder: 0,
          items: [],
        },
      ],
      updates: [],
      deletes: [],
    };
    const batch = {
      ...req,
      knowledgeUpdate: { fp: project_knowledge_fingerprint("preserve"), text: "note" },
    };
    await expect(
      store.apply_file_changes({ ...req, knowledgeUpdate: { fp: "stale", text: "note" } }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });
    vi.spyOn(ProjectDatabaseAccess.prototype, "add_asset").mockImplementationOnce(() => {
      throw new Error("asset failed");
    });
    await expect(store.apply_file_changes(batch)).rejects.toThrow("asset failed");
    expect(await database.read_knowledge(project_path)).toBe("preserve");
    expect((await database.get_all_meta(project_path))["project_runtime_revision.knowledge"]).toBe(
      1,
    );

    expect((await store.apply_file_changes(batch)).knowledgeUpdated).toBe(true);
    expect(await database.read_knowledge(project_path)).toBe("note\n- E:/game\n");
    expect((await database.get_all_meta(project_path))["project_runtime_revision.knowledge"]).toBe(
      2,
    );

    const full = "x".repeat(AGENT_DOCUMENT_MAX_BYTES);
    await database.transaction(project_path, (w) => w.set_knowledge(project_path, full));
    await store.apply_file_changes({
      ...req,
      expectedSectionRevisions: { files: 1 },
      sourceRecord: { paths: ["F:/other"], locale: "en-US" },
      creates: [
        {
          kind: "add",
          path: "b.txt",
          fileType: "TXT",
          content: Buffer.from("b"),
          sortOrder: 0,
          items: [],
        },
      ],
      deletes: ["a.txt"],
    });
    expect(await database.read_knowledge(project_path)).toBe(full);

    const res = await store.apply_agent_workspace_changes({
      projectPath: project_path,
      source: "agent_workspace_apply",
      batch: agent_batch({
        knowledge: [{ line: 1, fp: project_knowledge_fingerprint(full), text: "updated" }],
      }),
    });
    expect(res.sectionRevisions.knowledge).toBe(3);
    await expect(
      store.save_knowledge({
        projectPath: project_path,
        fp: project_knowledge_fingerprint(full),
        text: null,
      }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });
    expect(await database.read_knowledge(project_path)).toBe("updated");
  });

  it("文件结构事务支持改名、删除与重排，校验最终集合路径冲突并在异常时回滚", async () => {
    const { database, project_path, store, published } = await create_store("file-layout");
    await database.transaction(project_path, (w) => {
      w.add_asset(project_path, "book.txt", Buffer.from("source"), "TXT", 0);
      w.add_asset(project_path, "game", Buffer.from("old"), "TXT", 1);
      w.set_items(project_path, [
        create_item({ id: 7, file_path: "book.txt", status: "PROCESSED" }),
        create_item({ id: 8, file_path: "game", status: "NONE" }),
      ]);
    });

    // 非法改名与祖先冲突均在事务中拒绝且不发事件
    await expect(
      store.apply_file_changes({
        projectPath: project_path,
        source: "test",
        expectedSectionRevisions: { files: 0 },
        revisionSections: ["files"],
        creates: [],
        updates: [{ file_path: "book.txt", new_file_path: "../bad.txt", line: 1 }],
        deletes: ["game"],
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    await expect(
      store.apply_file_changes({
        projectPath: project_path,
        source: "test",
        expectedSectionRevisions: { files: 0 },
        revisionSections: ["files"],
        creates: [
          {
            kind: "add",
            path: "game/readme.txt",
            fileType: "TXT",
            content: Buffer.from("x"),
            sortOrder: 2,
            items: [],
          },
        ],
        updates: [],
        deletes: [],
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(await database.get_asset_count(project_path)).toBe(2);
    expect(published).toEqual([]);

    // 同批删除旧 game 并新增 game/readme.txt、改名 book.txt
    const moved = await store.apply_file_changes({
      projectPath: project_path,
      source: "project_file_changes",
      expectedSectionRevisions: { files: 0 },
      revisionSections: ["files"],
      creates: [
        {
          kind: "add",
          path: "game/readme.txt",
          fileType: "TXT",
          content: Buffer.from("new"),
          sortOrder: 1,
          items: [],
        },
      ],
      updates: [{ file_path: "book.txt", new_file_path: "folder/book.txt", line: 1 }],
      deletes: ["game"],
    });
    expect(moved.sectionRevisions).toMatchObject({ files: 1, items: 1 });
    expect(await database.get_all_items(project_path)).toMatchObject([
      { id: 7, file_path: "folder/book.txt" },
    ]);
    expect((await database.read_asset_content(project_path, "folder/book.txt"))?.toString()).toBe(
      "source",
    );

    // 重排只更新 files section
    await store.reorder_project_files({
      projectPath: project_path,
      expectedSectionRevisions: { files: 1 },
      orderedPaths: ["game/readme.txt", "folder/book.txt"],
    });
    expect(
      (await database.get_all_asset_records(project_path)).map((a) => [a.path, a.sort_order]),
    ).toEqual([
      ["game/readme.txt", 0],
      ["folder/book.txt", 1],
    ]);
    expect(published.at(-1)).toMatchObject({
      source: "project_reorder_files",
      updatedSections: ["files"],
    });
  });

  it("翻译与重翻补丁局部更新目标条目并拒绝不存在 ID，人工修改推进 proofreading 修订与精确统计失效范围", async () => {
    const { database, project_path, store, published } = await create_store("patches");
    await seed_items(database, project_path, true);
    await database.transaction(project_path, (w) =>
      w.upsert_meta_entries(project_path, {
        translation_extras: { total_line: 2, processed_line: 0 },
      }),
    );

    const t_ack = await store.apply_translation_item_patches({
      projectPath: project_path,
      items: [{ item_id: 1, patch: { dst: "译文", name_dst: "译名", status: "PROCESSED" } }],
    });
    expect(t_ack).toEqual({ changed_item_ids: [1], section_revisions: { items: 1 } });
    expect(published.at(-1)).toMatchObject({
      source: "translation_batch_update",
      updatedSections: ["items"],
      items: { mode: "delta", records: [{ item_id: 1 }] },
    });

    const r_ack = await store.apply_retranslation_item_patches({
      projectPath: project_path,
      items: [{ item_id: 2, patch: { dst: "重翻", status: "PROCESSED" } }],
    });
    expect(r_ack).toEqual({
      changed_item_ids: [2],
      section_revisions: { items: 2, proofreading: 1 },
    });

    await expect(
      store.apply_translation_item_patches({
        projectPath: project_path,
        items: [{ item_id: 99, patch: { dst: "x" } }],
      }),
    ).rejects.toMatchObject({ code: "runtime.internal_invariant" });

    // 人工变更按实际字段决定 qualityStatisticsScope，并保留旧 translation_extras
    for (const [fields, scope, rev] of [
      [{ name_dst: "新名" }, "none", 2],
      [{ dst: "校对正文" }, "post_replacement", 3],
    ] as const) {
      const res = await store.apply_project_item_changes({
        projectPath: project_path,
        expectedSectionRevisions: { items: rev, proofreading: rev - 1 },
        source: "proofreading_apply_item_changes",
        itemIds: [1],
        prepareChanges: (map) => {
          const cur = map.get(1)!;
          return [{ item_id: 1, current: cur, next: { ...cur, ...fields } }];
        },
      });
      expect(res.changes[0]).toMatchObject({
        qualityStatisticsScope: scope,
        items: { mode: "delta", changedIds: [1] },
      });
    }
    expect((await database.get_all_meta(project_path))["translation_extras"]).toEqual({
      total_line: 2,
      processed_line: 0,
    });
  });

  it("全量替换按主键顺序同步且校验非法条目不破坏旧事实，小数修订归一后冲突检查生效", async () => {
    const committed = vi.fn();
    const { database, project_path, store, published } = await create_store("replace", {
      projectEventHandler: committed,
    });
    await database.transaction(project_path, (w) =>
      w.set_meta(project_path, "project_runtime_revision.items", "1.8"),
    );

    await store.replace_project_items({
      projectPath: project_path,
      expectedSectionRevisions: { items: 1 },
      revisionSections: ["items"],
      updatedSections: ["items"],
      source: "test",
      items: [
        create_item({ id: 10, src: "十" }),
        create_item({ id: 2, src: "二" }),
        create_item({ src: "新" }),
      ],
    });
    expect(
      committed.mock.calls[0]?.[0].items.records.map((i: { item_id: number }) => i.item_id),
    ).toEqual([2, 10, 11]);
    expect((await database.get_all_meta(project_path))["project_runtime_revision.items"]).toBe(2);

    // 旧修订冲突拒绝
    await expect(
      store.replace_project_items({
        projectPath: project_path,
        expectedSectionRevisions: { items: 1 },
        revisionSections: ["items"],
        updatedSections: ["items"],
        source: "test",
        items: [],
      }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });

    // 非法条目在清空前拒绝
    const complete = create_item({ id: 1, src: "新" });
    const { dst: _dst, ...incomplete } = complete;
    const before = await database.get_all_items(project_path);
    for (const bad of [
      incomplete,
      { ...complete, extra_field: { invalid: undefined } },
      { ...complete, name_src: ["旧数组"] },
    ]) {
      await expect(
        store.replace_project_items({
          projectPath: project_path,
          requireExpectedSectionRevisions: false,
          revisionSections: ["items"],
          updatedSections: ["items"],
          source: "test",
          items: [bad as Item],
        }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
    }
    expect(await database.get_all_items(project_path)).toEqual(before);
    expect(published).toHaveLength(1);
  });

  it.each(["internal", "public"] as const)(
    "提交后 %s 事件失败保留已提交事实，阻断公开发布并返回 committed_sync_failed",
    async (stage) => {
      const err = new Error(`${stage} failed`);
      const { database, project_path, store, published } = await create_store(
        `evt-${stage}`,
        stage === "internal"
          ? {
              projectEventHandler: () => {
                throw err;
              },
            }
          : {
              onPublish: () => {
                throw err;
              },
            },
      );
      await database.transaction(project_path, (w) =>
        w.add_asset(project_path, "a.txt", Buffer.from("a"), "TXT", 0),
      );

      await expect(
        store.reorder_project_files({
          projectPath: project_path,
          expectedSectionRevisions: { files: 0 },
          orderedPaths: ["a.txt"],
        }),
      ).rejects.toMatchObject({
        code: "data.committed_sync_failed",
        public_details: {
          committed: true,
          section_revisions: expect.objectContaining({ files: 1 }),
          action: "reload_project",
        },
        cause: err,
      });
      expect((await database.get_all_meta(project_path))["project_runtime_revision.files"]).toBe(1);
      expect(published).toEqual([]);
    },
  );

  it("质量规则、提示词与批量任务输入原子写入并推进各自修订，重置事务失败完整回滚", async () => {
    const handler = vi.fn();
    const { database, project_path, store, published } = await create_store("quality", {
      projectEventHandler: handler,
    });

    const res = await store.apply_task_input({
      projectPath: project_path,
      expectedSectionRevisions: { quality: 0, prompts: 0 },
      input: {
        quality_rules: [
          {
            kind: "glossary",
            entries: [
              { entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: false },
            ],
            enabled: true,
            mode: null,
          },
        ],
        translation_prompt: { text: "翻译提示词", enabled: true },
      },
    });
    expect(res).toMatchObject({
      accepted: true,
      changes: [{ updatedSections: ["quality", "prompts"] }],
    });
    expect(await database.get_rules(project_path, "glossary")).toHaveLength(1);
    expect(await database.get_rule_text(project_path, "translation_prompt")).toBe("翻译提示词");
    expect(published.at(-1)).toMatchObject({
      source: "project_task_input_apply",
      updatedSections: ["quality", "prompts"],
    });

    // 提示词重置中途写入 meta 失败回滚
    vi.spyOn(ProjectDatabaseAccess.prototype, "upsert_meta_entries").mockImplementationOnce(() => {
      throw new Error("meta write failed");
    });
    await expect(
      store.save_prompt({
        projectPath: project_path,
        expectedSectionRevisions: { prompts: 1 },
        promptRuleType: "translation_prompt",
        text: null,
        revisionKey: "quality_prompt_revision.translation",
        enabledMetaKey: "translation_prompt_enable",
        enabled: false,
      }),
    ).rejects.toThrow("meta write failed");
    expect(await database.get_rule_text(project_path, "translation_prompt")).toBe("翻译提示词");
    expect((await database.get_all_meta(project_path))["translation_prompt_enable"]).toBe(true);
  });

  it("Agent 工作区混合写入单事务提交并按 commit -> cache -> public 发布，空变化不推进修订", async () => {
    const calls: string[] = [];
    const { database, project_path, store, published } = await create_store("agent-mixed", {
      projectEventHandler: (e) => {
        calls.push(`cache:${e.updatedSections.join(",")}`);
      },
      onPublish: () => calls.push("public"),
    });
    await seed_items(database, project_path, true);
    const orig_tx = database.transaction.bind(database);
    const tx_spy = vi.spyOn(database, "transaction").mockImplementation(async (p, cb) => {
      const r = await orig_tx(p, cb);
      calls.push("commit");
      return r;
    });

    const item1 = (await database.get_all_items(project_path))[0]!;
    // 无变化不提交不推修订
    const noop = await store.apply_agent_workspace_changes({
      projectPath: project_path,
      source: "agent_workspace_apply",
      batch: agent_batch({
        items: [{ line: 1, item_id: 1, fp: workspace_item_fp(item1), update: { dst: "" } }],
      }),
    });
    expect(noop).toMatchObject({ applied: {}, rejected: [] });
    expect(published).toEqual([]);

    calls.length = 0;
    tx_spy.mockClear();
    const ack = await store.apply_agent_workspace_changes({
      projectPath: project_path,
      source: "agent_workspace_apply",
      batch: agent_batch({
        items: [
          {
            line: 1,
            item_id: 1,
            fp: workspace_item_fp(item1),
            update: { dst: "译文", name_dst: "译名", status: "PROCESSED" },
          },
        ],
        quality: {
          glossary: {
            creates: [
              {
                line: 2,
                kind: "glossary",
                fields: { src: "姫", dst: "公主", info: "", case_sensitive: false },
                sort: -1,
              },
            ],
            updates: [],
            deletes: [],
          },
        },
        prompts: [
          {
            kind: "translation",
            line: 3,
            fp: project_agent_workspace_prompt("translation", null).fp,
            text: "正文",
          },
        ],
      }),
    });
    expect(tx_spy).toHaveBeenCalledOnce();
    expect(ack).toMatchObject({
      applied: { items: { updated: 1 } },
      sectionRevisions: { items: 1, proofreading: 1, quality: 1, prompts: 1 },
    });
    expect(calls).toEqual(["commit", "cache:items,proofreading,quality,prompts", "public"]);
    expect((await database.get_all_items(project_path)).map((i) => i.status)).toEqual([
      "PROCESSED",
      "NONE",
    ]);
  });

  it("Agent 工作区支持空正文与 null 提示词重置、中间失败全回滚、以及漂移对象部分提交", async () => {
    const committed = vi.fn();
    const { database, project_path, store, published } = await create_store("agent-edge", {
      projectEventHandler: committed,
    });
    await seed_items(database, project_path);

    // 提示词区分 null -> "" -> "覆盖" -> null
    let prev: string | null = null;
    for (const text of ["", "覆盖", null]) {
      const r = await store.apply_agent_workspace_changes({
        projectPath: project_path,
        source: "agent_workspace_apply",
        batch: agent_batch({
          prompts: [
            {
              kind: "translation",
              line: 1,
              fp: project_agent_workspace_prompt("translation", prev).fp,
              text,
            },
          ],
        }),
      });
      expect(r.rejected).toEqual([]);
      expect(await database.get_rule_text(project_path, "translation_prompt")).toBe(text);
      expect(committed.mock.calls.at(-1)?.[0].prompts).toMatchObject({ translation: { text } });
      prev = text;
    }

    // 中间写入失败整批回滚且不发事件
    const before_events = published.length;
    const item = (await database.get_all_items(project_path))[0]!;
    vi.spyOn(ProjectDatabaseAccess.prototype, "set_rule_text").mockImplementationOnce(() => {
      throw new Error("prompt write failed");
    });
    await expect(
      store.apply_agent_workspace_changes({
        projectPath: project_path,
        source: "agent_workspace_apply",
        batch: agent_batch({
          items: [
            {
              line: 1,
              item_id: 1,
              fp: workspace_item_fp(item),
              update: { dst: "回滚译文", status: "PROCESSED" },
            },
          ],
          prompts: [
            {
              kind: "translation",
              line: 2,
              fp: project_agent_workspace_prompt("translation", null).fp,
              text: "回滚",
            },
          ],
        }),
      }),
    ).rejects.toMatchObject({ cause: expect.objectContaining({ message: "prompt write failed" }) });
    expect((await database.get_all_items(project_path))[0]?.dst).toBe("");
    expect(published).toHaveLength(before_events);

    // 事务内对象漂移只拒绝目标并提交无关 prompt
    const stale_fp = workspace_item_fp(item);
    await database.transaction(project_path, (w) =>
      w.set_items(project_path, [{ ...item, dst: "外部译文" }]),
    );
    const partial = await store.apply_agent_workspace_changes({
      projectPath: project_path,
      source: "agent_workspace_apply",
      batch: agent_batch({
        items: [{ line: 1, item_id: 1, fp: stale_fp, update: { dst: "Agent" } }],
        prompts: [
          {
            kind: "translation",
            line: 2,
            fp: project_agent_workspace_prompt("translation", null).fp,
            text: "成功",
          },
        ],
      }),
    });
    expect(partial).toMatchObject({
      applied: { prompts: { updated: ["translation"] } },
      rejected: [{ scope: "items", op: "update", id: 1, reason: "fp_mismatch" }],
    });
    expect(partial.previousRevisions.prompts).toBeLessThan(partial.sectionRevisions.prompts!);
    expect((await database.get_all_items(project_path))[0]?.dst).toBe("外部译文");
    expect(await database.get_rule_text(project_path, "translation_prompt")).toBe("成功");
  });

  it("规则条目与模式同批写入只推进一次质量修订，单独启用提示词只推进提示词修订", async () => {
    const { database, project_path, store } = await create_store("agent-rule-state");
    const initial = {
      glossary: true,
      text_preserve: "smart",
      pre_replacement: true,
      post_replacement: true,
      translation_prompt: false,
    } as const;
    const update = { text_preserve: "custom", pre_replacement: false } as const;
    const only_quality = await store.apply_agent_workspace_changes({
      projectPath: project_path,
      source: "agent_workspace_apply",
      batch: agent_batch({
        quality: {
          text_preserve: {
            creates: [
              {
                line: 1,
                kind: "text_preserve",
                fields: { src: "\\\\ac", info: "控制符" },
                sort: -1,
              },
            ],
            updates: [],
            deletes: [],
          },
        },
        quality_rules: [{ line: 1, fp: project_agent_workspace_quality_rules(initial).fp, update }],
      }),
    });
    expect(only_quality.applied.quality_rules).toEqual(update);
    expect(await database.get_rules(project_path, "text_preserve")).toMatchObject([
      { src: "\\\\ac" },
    ]);
    expect(only_quality.sectionRevisions.quality).toBe(
      (only_quality.previousRevisions.quality ?? 0) + 1,
    );
    expect(only_quality.sectionRevisions.prompts).toBe(only_quality.previousRevisions.prompts);

    const next_rules_fp = project_agent_workspace_quality_rules({ ...initial, ...update }).fp;
    const only_prompt = await store.apply_agent_workspace_changes({
      projectPath: project_path,
      source: "agent_workspace_apply",
      batch: agent_batch({
        quality_rules: [{ line: 1, fp: next_rules_fp, update: { translation_prompt: true } }],
      }),
    });
    expect(only_prompt.sectionRevisions.quality).toBe(only_prompt.previousRevisions.quality);
    expect(only_prompt.sectionRevisions.prompts).toBe(
      (only_prompt.previousRevisions.prompts ?? 0) + 1,
    );
    const meta = await database.get_all_meta(project_path);
    expect(meta["pre_translation_replacement_enable"]).toBe(false);
    expect(meta["text_preserve_mode"]).toBe("custom");
    expect(meta["translation_prompt_enable"]).toBe(true);
  });
});
