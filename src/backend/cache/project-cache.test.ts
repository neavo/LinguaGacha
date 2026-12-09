import { describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import {
  evaluateProofreadingSlice,
  type ProofreadingSyncInput,
} from "../../shared/proofreading/proofreading-reader";
import type { ProjectDatabase, ProjectDatabaseAccess } from "../database/database-operations";
import { build_project_committed_change } from "../project/project-committed-change";
import { ProjectDataReader } from "../project/project-data-reader";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import { ProjectCache } from "./project-cache";

type MutableRecord = Record<string, unknown>;

function create_item(overrides: MutableRecord = {}): MutableRecord {
  return {
    id: 1,
    src: "こんにちは",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row: 0,
    file_type: "TXT",
    file_path: "script.txt",
    status: "NONE",
    ...overrides,
  };
}

function create_database(options: { meta?: MutableRecord; items?: MutableRecord[] } = {}) {
  const get_all_items = vi.fn(() => options.items ?? []);
  const get_items_by_ids = vi.fn((_path: string, ids: number[]) =>
    (options.items ?? []).filter((item) => ids.includes(Number(item["id"] ?? 0))),
  );
  const get_rules = vi.fn(() => []);
  const get_rule_text = vi.fn(() => null as string | null);
  const access = {
    get_all_meta: vi.fn(() => options.meta ?? {}),
    get_all_items,
    get_items_by_ids,
    get_all_asset_records: vi.fn(() => [{ path: "script.txt", sort_order: 0, file_type: "TXT" }]),
    get_rules,
    get_rule_text,
  } as unknown as ProjectDatabaseAccess & {
    get_all_items: ReturnType<typeof vi.fn>;
    get_items_by_ids: ReturnType<typeof vi.fn>;
    get_rules: ReturnType<typeof vi.fn>;
    get_rule_text: ReturnType<typeof vi.fn>;
  };
  return Object.assign(access, {
    read: async <T>(_path: string, cb: (reader: ProjectDatabaseAccess) => T) => cb(access),
  });
}

function create_cache(
  database: ProjectDatabaseAccess,
  logManager?: { warning: (message: string) => void },
) {
  const projectPath = "E:/Project/demo.lg";
  return new ProjectCache({
    projectPath,
    snapshot: new ProjectDataReader(database).read_snapshot(projectPath),
    database: database as unknown as ProjectDatabase,
    logManager: logManager ?? null,
    workerClient: {
      run: vi.fn(async (task: { type: string; input: ProofreadingSyncInput }) =>
        task.type === "proofreading_sync" ? evaluateProofreadingSlice(task.input) : {},
      ),
      dispose: vi.fn(async () => undefined),
    } as unknown as ComputeWorkerClient,
  });
}

describe("ProjectCache", () => {
  it("热机后隔离快照引用，增量提交只读变化条目而不触发全量读取", async () => {
    const items = [create_item({ id: 1 }), create_item({ id: 2, src: "こんばんは" })];
    const meta = {
      "project_runtime_revision.items": 1,
      "quality_rule_revision.glossary": 3,
      "quality_prompt_revision.translation": 4,
    };
    const database = create_database({ meta, items });
    const cache = create_cache(database);

    expect(cache.readSectionRevisions()).toMatchObject({ items: 1, quality: 3, prompts: 4 });
    const quality_copy = cache.quality.readBlock();
    quality_copy.glossary = { ...quality_copy.glossary, enabled: !quality_copy.glossary.enabled };
    expect(cache.quality.readBlock().glossary.enabled).not.toBe(quality_copy.glossary.enabled);

    database.get_all_items.mockClear();
    database.get_items_by_ids.mockClear();
    database.get_rules.mockClear();
    database.get_rule_text.mockClear();
    items[0] = create_item({ id: 1, dst: "你好" });

    await cache.applyCommittedChange({
      ...build_project_committed_change(
        database,
        {
          projectPath: "E:/Project/demo.lg",
          source: "translation_commit",
          updatedSections: ["items"],
          changedItemIds: [1],
          qualityStatisticsScope: "post_replacement",
        },
        meta,
      ),
      sectionRevisions: { items: 2 },
    });

    expect(cache.items.readItem(1)).toMatchObject({ dst: "你好" });
    expect(cache.items.readItem(2)).toMatchObject({ src: "こんばんは" });
    expect(database.get_items_by_ids).toHaveBeenCalledWith("E:/Project/demo.lg", [1]);
    expect(database.get_all_items).not.toHaveBeenCalled();
    expect(database.get_rules).not.toHaveBeenCalled();
    expect(database.get_rule_text).not.toHaveBeenCalled();
  });

  it("提交同步或刷新安装失败时按阶段恢复已提交事实或阻断读取直至重新热机", async () => {
    const meta: MutableRecord = {
      source_language: "EN",
      target_language: "KO",
      "project_runtime_revision.project": 0,
      "project_runtime_revision.items": 1,
    };
    const items = [create_item()];
    const database = create_database({ meta, items });
    const log_manager = { warning: vi.fn() };
    const cache = create_cache(database, log_manager);

    // 视图同步失败：等待自动重新热机后再抛出原始错误，缓存已对齐已提交事实。
    meta.target_language = "DE";
    meta["project_runtime_revision.project"] = 1;
    meta["project_runtime_revision.items"] = 2;
    database.get_rule_text.mockReturnValue("新提示词");
    database.get_all_items.mockReturnValue([create_item({ id: 2, src: "こんばんは" })]);
    vi.spyOn(cache.proofreading, "applyChange").mockImplementationOnce(() => {
      throw new Error("view failed");
    });

    await expect(
      cache.applyCommittedChange({
        ...build_project_committed_change(
          database,
          {
            projectPath: "E:/Project/demo.lg",
            source: "project_write",
            qualityStatisticsScope: "all",
            updatedSections: ["project", "items", "prompts"],
          },
          meta as JsonRecord,
        ),
        sectionRevisions: { project: 1, items: 2 },
      }),
    ).rejects.toThrow("view failed");
    expect(log_manager.warning).toHaveBeenCalled();
    expect(cache.settings.readBlock()).toMatchObject({ target_language: "DE" });
    expect(cache.items.readItem(2)).toMatchObject({ src: "こんばんは" });
    expect(cache.prompts.readBlock().translation.text).toBe("新提示词");

    // 刷新安装失败：阻断读取，显式 recover 后恢复完整快照。
    const expected = new ProjectDataReader(database).read_snapshot("E:/Project/demo.lg");
    vi.spyOn(cache.files, "replace").mockImplementationOnce(() => {
      throw new Error("install failed");
    });
    await expect(cache.refresh()).rejects.toThrow("install failed");
    expect(() => cache.items.readItems()).toThrow(
      expect.objectContaining({ code: "data.committed_sync_failed" }),
    );
    await cache.recover();
    expect(cache.items.readItems()).toEqual(expected.items);
    expect(cache.files.readFileEntries()).toEqual(Object.values(expected.files));
    expect(cache.readSectionRevisions()).toEqual(expected.section_revisions);
  });
});
