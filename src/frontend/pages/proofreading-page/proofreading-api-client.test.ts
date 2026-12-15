import { beforeEach, describe, expect, it, vi } from "vitest";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { build_project_item_public_record, create_item } from "@domain/item";
import { createProofreadingApiClient } from "./proofreading-api-client";

const api_fetch_mock = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api_fetch_mock }));

describe("proofreading-api-client", () => {
  beforeEach(() => api_fetch_mock.mockReset());

  it("封装 sync/list/window/context/raw_item 查询契约，缺失窗口回退空结构、缺失原始条目抛错", async () => {
    const client = createProofreadingApiClient(api_fetch);
    const raw_item = {
      ...build_project_item_public_record(create_item({ id: 1, row: 2 })),
      extra_field: null,
    };
    const context = {
      rows: [
        { row_id: "1", row_number: 1, src: "原文", dst: "译文", name_src: null, name_dst: null },
      ],
      has_before: false,
      has_after: true,
    };

    api_fetch_mock
      .mockResolvedValueOnce({
        syncState: {
          projectId: "demo.lg",
          sourceLanguage: "ja",
          targetLanguage: "zh-CN",
          revisions: { files: 1, items: 6, quality: 1, proofreading: 1 },
          defaultFilters: {
            outcomes: [],
            files: { mode: "selected", values: [] },
            glossary_entry_ids: [],
            include_without_glossary_miss: true,
          },
        },
        sectionRevisions: { items: 6, quality: 1, proofreading: 1, prompts: 3 },
      })
      .mockResolvedValueOnce({
        view: {
          projectId: "demo.lg",
          revisions: { files: 1, items: 1, quality: 1, proofreading: 1 },
          view_id: "view-1",
          row_count: 1,
          window_start: 0,
          window_rows: [],
          invalid_regex_message: null,
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ context })
      .mockResolvedValueOnce({ item: raw_item })
      .mockResolvedValueOnce({ item: null });

    const sync = await client.sync_proofreading_cache({
      sourceLanguage: "ja",
      targetLanguage: "zh-CN",
    });
    expect(sync.sectionRevisions.prompts).toBe(3);

    const view = await client.build_proofreading_list_view({
      filters: { ...sync.syncState.defaultFilters, outcomes: ["NO_WARNING"] },
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    expect(view.view_id).toBe("view-1");

    await expect(
      client.read_proofreading_list_window({ view_id: "view-1", start: 0, count: 10 }),
    ).resolves.toMatchObject({ view_id: "", row_count: 0, rows: [] });
    const query = { row_id: "2", direction: "before", limit: 3 } as const;
    await expect(client.read_proofreading_context(query)).resolves.toEqual(context);
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/proofreading/query", {
      action: "context",
      ...query,
    });

    const raw_input = { row_id: "1", project_path: "demo.lg" };
    await expect(client.read_proofreading_raw_item(raw_input)).resolves.toEqual(raw_item);
    await expect(client.read_proofreading_raw_item(raw_input)).rejects.toThrow();

    expect(api_fetch_mock.mock.calls.map(([, b]) => (b as { action: string }).action)).toEqual([
      "sync",
      "list",
      "window",
      "context",
      "raw_item",
      "raw_item",
    ]);
  });
});
