import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create_item } from "../../domain/item";
import { ProjectCache } from "../cache/project-cache";
import { ProjectDatabase } from "../database/database-operations";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import { ProjectWriteStore } from "../project/project-write-store";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import { BatchTranslationProjectStore } from "./batch-translation-project-store";

describe("BatchTranslationProjectStore", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** 用独立工程记录数据库写入和发布事件，保留格式私有字段用于核对。 */
  async function create_store() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-task-store-"));
    const project_path = path.join(directory, "task.lg");
    const database = new ProjectDatabase("1.0.0");
    const cache = new ProjectCache({
      projectPath: project_path,
      database,
      logManager: null,
      workerClient: {
        run: async () => ({}),
        dispose: async () => undefined,
      } as unknown as ComputeWorkerClient,
    });
    const published: ProjectCommittedChange[] = [];
    cleanups.push(async () => {
      await database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    await database.create_project(project_path, (writer) => {
      writer.add_asset(project_path, "demo.txt", Buffer.from("原文"), "TXT");
      writer.set_items(project_path, [
        create_item({
          id: 1,
          src: "原文",
          name_src: "原名",
          file_path: "demo.txt",
          row: 7,
          extra_field: { speaker: "春" },
        }),
        create_item({ id: 2, src: "待翻", file_path: "demo.txt", row: 8 }),
      ]);
    });
    const write_store = new ProjectWriteStore(database, vi.fn(), (payload) => {
      published.push(payload);
      return null;
    });
    return {
      database,
      project_path,
      cache,
      store: new BatchTranslationProjectStore(project_path, cache, write_store),
      published,
    };
  }

  it("提交翻译与重翻结果时保留既有字段、按场景推进修订并发布行级变更", async () => {
    const { database, project_path, store, published } = await create_store();

    const translated = await store.commit_translation_batch(
      [{ item_id: 1, dst: "译文", name_dst: "译名", status: "PROCESSED" }],
      false,
    );
    expect(translated).toEqual({ changed_item_ids: [1], section_revisions: { items: 1 } });
    expect(published[0]).toMatchObject({
      source: "translation_batch_update",
      updatedSections: ["items"],
      items: { mode: "delta", records: [{ item_id: 1 }] },
    });

    const retranslated = await store.commit_translation_batch(
      [{ item_id: 2, dst: "重翻译文", status: "PROCESSED" }],
      true,
    );
    expect(retranslated).toEqual({
      changed_item_ids: [2],
      section_revisions: { items: 2, proofreading: 1 },
    });
    expect(published[1]).toMatchObject({
      source: "retranslate_items",
      updatedSections: ["items", "proofreading"],
      items: { mode: "delta", records: [{ item_id: 2 }] },
    });
    expect(await database.get_all_items(project_path)).toMatchObject([
      { id: 1, dst: "译文", name_dst: "译名", extra_field: { speaker: "春" }, status: "PROCESSED" },
      { id: 2, dst: "重翻译文", status: "PROCESSED" },
    ]);
  });

  it("翻译清单的目标语言已变或条目缺失时，指出需要重新筛选的原因", async () => {
    const { cache, store } = await create_store();
    await cache.refresh();
    const current = cache.settings.readBlock().target_language;
    const items = [{ item_id: 99, fp: "abcd" }];
    for (const [target_language, reason] of [
      [current === "ZH" ? "EN" : "ZH", "target_language_changed"],
      [current, "target_missing"],
    ] as const) {
      expect(() => store.get_translation_items({ target_language, items })).toThrow(
        expect.objectContaining({
          code: "data.revision_conflict",
          public_details: expect.objectContaining({ action: "workspace_run", reason }),
        }),
      );
    }
  });

  it("构建任务质量快照时保留工程自定义提示词启用态", async () => {
    const { cache, database, project_path, store } = await create_store();
    await database.transaction(project_path, (writer) => {
      writer.set_rule_text(project_path, "translation_prompt", "自定义翻译提示词");
      writer.upsert_meta_entries(project_path, {
        translation_prompt_enable: true,
        "quality_prompt_revision.translation": 2,
      });
    });
    await cache.refresh();
    expect(store.build_quality_snapshot()).toMatchObject({
      translation_prompt: "自定义翻译提示词",
      translation_prompt_enable: true,
    });
  });
});
