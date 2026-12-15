import { describe, expect, it, vi } from "vitest";

import { build_project_item_public_record, create_item } from "../../domain/item";
import type { JsonRecord } from "../../domain/json";
import type { ProofreadingCache } from "../cache/proofreading-cache";
import { ProofreadingQueryService } from "./proofreading-query-service";

function create_cache(): ProofreadingCache {
  const base = {
    projectPath: "E:/Project/demo.lg",
    sectionRevisions: { items: 3, quality: 2, proofreading: 1 },
  };
  return {
    rawItem: vi.fn(() => ({
      ...base,
      sectionRevisions: { items: 9 },
      data: build_project_item_public_record(create_item({ id: 1, row: 1 })),
    })),
    sync: vi.fn(async () => ({
      ...base,
      data: {
        projectId: "E:/Project/demo.lg",
        sourceLanguage: "JA",
        targetLanguage: "ZH",
        revisions: { files: 4, items: 3, quality: 2, proofreading: 1 },
        defaultFilters: {
          outcomes: ["GLOSSARY"],
          files: { mode: "selected", values: [] },
          glossary_entry_ids: [],
          include_without_glossary_miss: true,
        },
      },
    })),
    list: vi.fn(async () => ({
      ...base,
      data: {
        projectId: "E:/Project/demo.lg",
        revisions: { files: 4, items: 3, quality: 2, proofreading: 1 },
        view_id: "view-1",
        row_count: 0,
        window_start: 0,
        window_rows: [],
        invalid_regex_message: null,
      },
    })),
    warningCount: vi.fn(async () => ({ ...base, data: 3 })),
    warnings: vi.fn(async (query) => ({
      ...base,
      data: { total_item_count: 0, items: [], query },
    })),
    window: vi.fn(),
    rowIdsRange: vi.fn(),
    rowIndex: vi.fn(),
    itemsByRowIds: vi.fn(async () => ({
      ...base,
      data: [{ item_id: 1, src: "原文", dst: "译文" }],
    })),
    context: vi.fn(async () => ({
      ...base,
      data: {
        rows: [
          { row_id: "1", row_number: 1, src: "原文", dst: "译文", name_src: null, name_dst: null },
        ],
        has_before: false,
        has_after: true,
      },
    })),
    filterPanel: vi.fn(),
  } as unknown as ProofreadingCache;
}

describe("ProofreadingQueryService", () => {
  it("适配 sync、list、row/context、warning_count、raw_item 及文件选择查询", async () => {
    const cache = create_cache();
    const service = new ProofreadingQueryService({ projectPath: "E:/Project/demo.lg", cache });

    await expect(service.query({ action: "warning_count" })).resolves.toMatchObject({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { items: 3, quality: 2, proofreading: 1 },
      warningCount: 3,
    });
    await expect(
      service.query({ action: "raw_item", row_id: "1", project_path: "E:/Project/demo.lg" }),
    ).resolves.toEqual({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { items: 9 },
      item: build_project_item_public_record(create_item({ id: 1, row: 1 })),
    });
    await expect(
      service.query({ action: "sync", source_language: "JA", target_language: "ZH" }),
    ).resolves.toMatchObject({
      syncState: { sourceLanguage: "JA", targetLanguage: "ZH" },
      defaultFilters: { outcomes: ["GLOSSARY"] },
    });

    const selections: JsonRecord[] = [
      { mode: "default" },
      { mode: "selected", values: [] },
      {
        mode: "selected",
        values: [{ file_path: "book.epub", internal_file_path: "Text/01.xhtml" }],
      },
    ];
    for (const files of selections) {
      await service.query({
        action: "list",
        query: {
          filters: { outcomes: ["NO_WARNING", "NONE"], files },
          keyword: "原文",
          window_anchor: { row_id: "17", offset: 7 },
          window_count: 11,
        },
      });
      expect(cache.list).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({ outcomes: ["NO_WARNING", "NONE"], files }),
          window_anchor: { row_id: "17", offset: 7 },
          window_count: 11,
        }),
      );
    }

    await expect(
      service.query({ action: "items_by_row_ids", row_ids: ["1"] }),
    ).resolves.toMatchObject({
      rows: [{ item_id: 1, src: "原文", dst: "译文" }],
    });
    const query = { row_id: "2", direction: "before", limit: 3 };
    await expect(service.query({ action: "context", ...query })).resolves.toMatchObject({
      context: { rows: [{ row_id: "1" }], has_before: false, has_after: true },
    });
    expect(cache.context).toHaveBeenCalledWith(query);
  });

  it("拒绝过期工程路径、无效条目、文件选择与上下文分页参数", async () => {
    const cache = create_cache();
    const service = new ProofreadingQueryService({ projectPath: "E:/Project/demo.lg", cache });
    for (const row_id of ["", "0", "-1", "1.5", "01", "NaN", "9007199254740992", 1, null]) {
      await expect(
        service.query({ action: "raw_item", row_id, project_path: "E:/Project/demo.lg" }),
      ).rejects.toMatchObject({ diagnostic_context: { field: "row_id" } });
    }
    await expect(
      service.query({ action: "raw_item", row_id: "1", project_path: "old.lg" }),
    ).rejects.toMatchObject({ diagnostic_context: { reason: "stale_proofreading_project" } });
    expect(cache.rawItem).not.toHaveBeenCalled();

    await expect(
      service.query({
        action: "list",
        query: { filters: { files: { mode: "selected", values: [{ file_path: "book.epub" }] } } },
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    await expect(
      service.query({ action: "context", row_id: "1", direction: "sideways" }),
    ).rejects.toMatchObject({ diagnostic_context: { field: "direction" } });
    await expect(service.query({ action: "context", row_id: "1", limit: 0 })).rejects.toMatchObject(
      { diagnostic_context: { field: "limit" } },
    );
  });
});
