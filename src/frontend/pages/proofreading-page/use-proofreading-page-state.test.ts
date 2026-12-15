import { create_batch_task_snapshot, type BatchTaskListSnapshot } from "@domain/batch-task";
import { empty_batch_task_list_snapshot, read_batch_task_list_snapshot } from "@shared/batch-task";
import { act, createElement, StrictMode, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import {
  normalize_project_write_result,
  type ProjectWriteCommitRequest,
} from "@frontend/app/state/desktop-project-write";
import type { ProjectChangeSignal } from "@frontend/app/state/project-change-signal";
import { INPUT_QUERY_DEBOUNCE_MS } from "@frontend/widgets/interactions/use-debounce";
import type { ProjectItemPublicRecord } from "@domain/item";
import type { ProjectDataSectionRevisions } from "@shared/project-event";
import {
  create_empty_proofreading_filter_panel_state,
  create_empty_proofreading_list_view,
  type ProofreadingClientItem,
  type ProofreadingFilterOptions,
} from "@shared/proofreading/proofreading-types";
import { useProofreadingPageState } from "@frontend/pages/proofreading-page/use-proofreading-page-state";
import { resolve_prefetched_list_window_bounds } from "@frontend/pages/proofreading-page/proofreading-list-query-utils";

const page_ui = new Map<string, unknown>();
const page_snapshots = new Map<string, { seq?: number; data: unknown }>();

const { push_toast_mock } = vi.hoisted(() => ({ push_toast_mock: vi.fn() }));

let runtime_fixture: {
  settings_snapshot: { source_language: string; target_language: string };
  project_snapshot: { loaded: boolean; path: string };
  task_snapshot: BatchTaskListSnapshot;
  runtime_snapshot: { revision: number; owner: "batch_translation" | "agent" | null };
  update_task: ReturnType<typeof vi.fn>;
  project_change_signal: ProjectChangeSignal;
  commit_project_write: ReturnType<typeof vi.fn>;
  refresh_project_state: ReturnType<typeof vi.fn>;
};

let navigation_fixture: {
  proofreading_lookup_intent: {
    keyword: string;
    is_regex: boolean;
    scope: "src" | "dst" | "all";
  } | null;
  clear_proofreading_lookup_intent: ReturnType<typeof vi.fn>;
};

let client_fixture: {
  sync_proofreading_cache: ReturnType<typeof vi.fn>;
  build_proofreading_list_view: ReturnType<typeof vi.fn>;
  read_proofreading_list_window: ReturnType<typeof vi.fn>;
  read_proofreading_row_ids_range: ReturnType<typeof vi.fn>;
  resolve_proofreading_row_index: ReturnType<typeof vi.fn>;
  read_proofreading_items_by_row_ids: ReturnType<typeof vi.fn>;
  read_proofreading_context: ReturnType<typeof vi.fn>;
  read_proofreading_raw_item: ReturnType<typeof vi.fn>;
  build_proofreading_filter_panel: ReturnType<typeof vi.fn>;
};

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    ...runtime_fixture,
    active_project: {
      pageUi: page_ui,
      pageSnapshots: page_snapshots,
      update_task: runtime_fixture.update_task,
    },
  }),
  useProjectChangeSignal: () => runtime_fixture.project_change_signal,
  useBatchTaskSnapshot: () => runtime_fixture.task_snapshot,
  useRuntimeSnapshot: () => runtime_fixture.runtime_snapshot,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast_mock,
  push_toast: push_toast_mock,
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => navigation_fixture,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string) =>
      key === "proofreading_page.feedback.clear_translation_success"
        ? "已清空 {COUNT} 条译文"
        : key === "proofreading_page.feedback.clear_translation_and_reset_status_success"
          ? "已清空 {COUNT} 条译文并重置状态"
          : key,
  }),
}));
vi.mock("@frontend/pages/proofreading-page/proofreading-api-client", () => ({
  createProofreadingApiClient: () => client_fixture,
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: vi.fn(),
  report_renderer_error: vi.fn(async () => undefined),
}));

function make_project_item(
  overrides: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord {
  return {
    item_id: 1,
    src: "",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: 0,
    file_type: "TXT",
    file_path: "",
    status: "NONE",
    ...overrides,
  };
}

function make_client_item(
  item_id: number | string,
  overrides: Partial<ProofreadingClientItem> = {},
): ProofreadingClientItem {
  return {
    item_id,
    row_id: String(item_id),
    file_path: `chapter${item_id}.txt`,
    internal_file_path: null,
    row_number: Number(item_id),
    src: `foo-${item_id}`,
    dst: `bar-${item_id}`,
    name_src: null,
    name_dst: null,
    status: "NONE",
    warnings: [],
    glossary_applications: [],
    ...overrides,
  };
}

function make_signal(
  seq: number,
  options: {
    mode?: "full" | "delta" | "noop";
    itemIds?: Array<number | string>;
    updatedSections?: Array<ProjectChangeSignal["updated_sections"][number] | "task">;
    sectionRevisions?: ProjectDataSectionRevisions;
  } = {},
): ProjectChangeSignal {
  const mode = options.mode ?? "full";
  const req_sections =
    options.updatedSections ??
    (mode === "noop"
      ? ["proofreading"]
      : mode === "delta"
        ? ["items"]
        : ["project", "items", "quality"]);
  const updated_sections = req_sections.filter(
    (s): s is ProjectChangeSignal["updated_sections"][number] => s !== "task",
  );
  return {
    seq,
    sectionSeqs: Object.fromEntries(updated_sections.map((s) => [s, seq])),
    reason: mode === "noop" ? "task_status_refresh" : "translation_commit",
    updated_sections,
    results:
      updated_sections.length === 0
        ? []
        : [
            {
              applied: true,
              source: mode === "noop" ? "task_status_refresh" : "translation_commit",
              projectRevision: seq,
              qualityStatisticsScope: "all",
              updatedSections: updated_sections,
              ...(updated_sections.includes("items")
                ? {
                    items:
                      mode === "delta"
                        ? {
                            mode: "delta" as const,
                            changedIds: (options.itemIds ?? []).map(Number),
                          }
                        : { mode: "full" as const },
                  }
                : {}),
              sectionRevisions: options.sectionRevisions ?? {},
            },
          ],
  };
}

function make_sync_state(
  default_filter_patch: Partial<ProofreadingFilterOptions> = {},
  section_revisions_patch: ProjectDataSectionRevisions = {},
) {
  const syncState = {
    projectId: "E:/demo/sample.lg",
    sourceLanguage: "JA",
    targetLanguage: "ZH",
    revisions: { items: 7, quality: 0, proofreading: 1 },
    files: [],
    defaultFilters: {
      outcomes: ["NO_WARNING", "NONE"],
      files: { mode: "default" as const },
      glossary_entry_ids: [],
      include_without_glossary_miss: true,
      ...default_filter_patch,
    },
  };
  return {
    syncState,
    sectionRevisions: { ...syncState.revisions, prompts: 0, ...section_revisions_patch },
  };
}

function make_list_view(item: ProofreadingClientItem = make_client_item(1)) {
  return {
    ...create_empty_proofreading_list_view(),
    projectId: "E:/demo/sample.lg",
    revisions: { items: 7, quality: 0, proofreading: 1 },
    view_id: "view-1",
    row_count: 1,
    window_start: 0,
    window_rows: [item],
  };
}

function make_filter_panel() {
  return {
    ...create_empty_proofreading_filter_panel_state(),
    available_outcomes: ["NONE"],
    outcome_count_by_code: { NONE: 1 },
    glossary_term_entries: [],
    without_glossary_miss_count: 1,
  };
}

describe("useProofreadingPageState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest_state: ReturnType<typeof useProofreadingPageState> | null = null;
  let render_page = true;

  beforeEach(() => {
    page_ui.clear();
    page_snapshots.clear();
    push_toast_mock.mockReset();
    runtime_fixture = {
      settings_snapshot: { source_language: "JA", target_language: "ZH" },
      project_snapshot: { loaded: true, path: "E:/demo/sample.lg" },
      task_snapshot: empty_batch_task_list_snapshot(),
      runtime_snapshot: { revision: 0, owner: null },
      update_task: vi.fn((snapshot: unknown) => {
        runtime_fixture = {
          ...runtime_fixture,
          task_snapshot: read_batch_task_list_snapshot(snapshot),
        };
      }),
      project_change_signal: make_signal(0, { updatedSections: [] }),
      commit_project_write: vi.fn(async ({ run, prepare }: ProjectWriteCommitRequest) => {
        const payload = await run();
        const write_result = normalize_project_write_result(payload);
        await prepare?.({ payload, write_result });
        return { payload, write_result };
      }),
      refresh_project_state: vi.fn(async () => {}),
    };
    navigation_fixture = {
      proofreading_lookup_intent: null,
      clear_proofreading_lookup_intent: vi.fn(),
    };
    client_fixture = {
      sync_proofreading_cache: vi.fn(async () => make_sync_state()),
      build_proofreading_list_view: vi.fn(async () => make_list_view()),
      read_proofreading_list_window: vi.fn(async () => ({
        view_id: "view-1",
        start: 0,
        row_count: 1,
        rows: make_list_view().window_rows,
      })),
      read_proofreading_row_ids_range: vi.fn(async () => ["1"]),
      resolve_proofreading_row_index: vi.fn(async () => 0),
      read_proofreading_items_by_row_ids: vi.fn(async ({ row_ids }: { row_ids: string[] }) =>
        row_ids.map((id) => make_client_item(Number(id))),
      ),
      read_proofreading_context: vi.fn(async () => ({
        rows: [],
        has_before: false,
        has_after: false,
      })),
      read_proofreading_raw_item: vi.fn(async () => make_project_item()),
      build_proofreading_filter_panel: vi.fn(async () => make_filter_panel()),
    };
    vi.mocked(api_fetch).mockReset().mockResolvedValue({ accepted: true, changes: [] });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    latest_state = null;
    render_page = true;
    vi.useRealTimers();
  });

  function Probe(): JSX.Element | null {
    latest_state = useProofreadingPageState();
    return null;
  }

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function render_hook(options: { strict?: boolean } = {}): Promise<void> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    render_page = true;
    const node = options.strict
      ? createElement(StrictMode, null, createElement(Probe))
      : createElement(Probe);
    await act(async () => root?.render(render_page ? node : null));
    await flush();
  }

  async function unmount_page(): Promise<void> {
    render_page = false;
    latest_state = null;
    await act(async () => root?.render(null));
    await flush();
  }

  it("首刷展开默认筛选、编辑保存与空串全部替换携带当前 revision 锁，Agent 运行时锁定写入口", async () => {
    client_fixture.sync_proofreading_cache.mockResolvedValueOnce(
      make_sync_state({
        outcomes: ["NO_WARNING", "NONE", "PROCESSED"],
        glossary_entry_ids: ["magic"],
      }),
    );
    client_fixture.read_proofreading_items_by_row_ids
      .mockResolvedValueOnce([make_client_item(1, { dst: "最新译文" })])
      .mockResolvedValueOnce([make_client_item(1, { dst: "最新译文" })])
      .mockResolvedValueOnce([
        make_client_item(1, { dst: "旧译文" }),
        make_client_item(2, { dst: "旧2" }),
      ]);
    client_fixture.read_proofreading_row_ids_range.mockResolvedValueOnce(["1", "2"]);
    await render_hook();

    expect(latest_state).toMatchObject({
      cache_status: "ready",
      settled_project_path: "E:/demo/sample.lg",
    });
    expect(client_fixture.build_proofreading_list_view).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({ glossary_entry_ids: ["magic"] }),
      }),
    );

    // 打开编辑弹窗读最新正文并携带列表 revision 锁保存
    await act(async () => latest_state?.open_edit_dialog("1"));
    expect(latest_state?.dialog_state.draft_item.dst).toBe("最新译文");
    act(() => latest_state?.update_dialog_draft({ dst: "新译文", name_dst: "新姓名" }));
    await act(async () => latest_state?.save_dialog_entry());
    expect(api_fetch).toHaveBeenCalledWith("/api/proofreading/items/update", {
      changes: [{ item_id: 1, dst: "新译文", name_dst: "新姓名" }],
      expected_section_revisions: { items: 7, proofreading: 1 },
    });

    // 空替换文本也按当前 revision 提交 replace-all
    await act(async () => {
      latest_state?.update_search_keyword("旧");
      latest_state?.update_replace_text("");
    });
    await act(async () => latest_state?.replace_all_visible_matches());
    expect(api_fetch).toHaveBeenCalledWith("/api/proofreading/items/replace-all", {
      item_ids: [1, 2],
      search_text: "旧",
      replace_text: "",
      is_regex: false,
      expected_section_revisions: { items: 7, proofreading: 1 },
    });

    // Agent 运行时切为只读并拒绝批量写入口
    runtime_fixture = { ...runtime_fixture, runtime_snapshot: { revision: 1, owner: "agent" } };
    await render_hook();
    expect(latest_state?.readonly).toBe(true);
    await act(async () => {
      latest_state?.request_retranslate_row_ids(["1"]);
      latest_state?.request_set_translation_status_row_ids(["1"], "PROCESSED");
    });
    expect(latest_state?.pending_confirmation).toBeNull();
  });

  it("上下文跳转先保存再重置查询并定位已排除目标，忽略重复点击与关闭后迟到响应", async () => {
    await render_hook();
    await act(async () => {
      latest_state?.update_file_selection({
        mode: "selected",
        values: [{ file_path: "chapter1.txt", internal_file_path: null }],
      });
    });
    await act(async () => latest_state?.open_edit_dialog("1"));
    act(() => {
      latest_state?.update_dialog_draft({ dst: "已修改译文" });
      latest_state?.update_search_keyword("旧搜索");
    });

    const target = make_client_item(2, { status: "EXCLUDED" });
    const target_view = { ...make_list_view(target), view_id: "target-view" };
    const view_defer = Promise.withResolvers<typeof target_view>();
    client_fixture.build_proofreading_list_view.mockReturnValueOnce(view_defer.promise);

    let nav!: Promise<void>;
    await act(async () => {
      nav = latest_state!.open_context_item("2");
      await latest_state!.open_context_item("3"); // 重复点击被忽略
    });
    expect(api_fetch).toHaveBeenCalledWith(
      "/api/proofreading/items/update",
      expect.objectContaining({
        changes: [expect.objectContaining({ item_id: 1, dst: "已修改译文" })],
      }),
    );
    expect(latest_state?.dialog_state.pending).toBe(true);
    expect(latest_state?.search_keyword).toBe("旧搜索");

    // 跳转期间到达的 delta 事件延后执行，不抢占导航
    client_fixture.build_proofreading_list_view.mockResolvedValue(target_view);
    client_fixture.read_proofreading_list_window.mockResolvedValue({
      view_id: target_view.view_id,
      start: 0,
      row_count: 1,
      rows: [target],
    });
    runtime_fixture.project_change_signal = make_signal(1, { mode: "delta", itemIds: [1] });
    await render_hook();
    expect(client_fixture.sync_proofreading_cache).toHaveBeenCalledTimes(1);

    await act(async () => {
      view_defer.resolve(target_view);
      await nav;
    });
    expect(latest_state).toMatchObject({
      search_keyword: "",
      selected_row_ids: ["2"],
      active_row_id: "2",
      scroll_to_row: { row_id: "2" },
      dialog_state: {
        open: true,
        target_row_id: "2",
        pending: false,
        view: { kind: "edit" },
        draft_item: { dst: "bar-2" },
      },
    });

    // 关闭弹窗后迟到的详情响应不得重新打开弹窗
    const late_detail = Promise.withResolvers<ProofreadingClientItem[]>();
    client_fixture.read_proofreading_items_by_row_ids
      .mockResolvedValueOnce([target])
      .mockReturnValueOnce(late_detail.promise);
    let nav2!: Promise<void>;
    await act(async () => {
      nav2 = latest_state!.open_context_item("3");
    });
    act(() => latest_state?.request_close_dialog());
    await act(async () => {
      late_detail.resolve([make_client_item(3)]);
      await nav2;
    });
    expect(latest_state?.dialog_state).toMatchObject({ open: false, target_row_id: null });
  });

  it.each(["save", "list", "detail"])("上下文跳转 %s 失败保留原查询、选区和草稿", async (stage) => {
    await render_hook();
    await act(async () => latest_state?.open_edit_dialog("1"));
    act(() => {
      latest_state?.update_search_keyword("保留搜索");
      latest_state?.update_dialog_draft({ dst: "保留草稿" });
    });
    const prev_rows = latest_state?.visible_items;
    const error = new Error(stage);
    if (stage === "save") vi.mocked(api_fetch).mockRejectedValueOnce(error);
    if (stage === "list") client_fixture.build_proofreading_list_view.mockRejectedValueOnce(error);
    if (stage === "detail") {
      client_fixture.read_proofreading_items_by_row_ids
        .mockResolvedValueOnce([make_client_item(1)])
        .mockRejectedValueOnce(error);
    }

    await act(async () => latest_state?.open_context_item("2"));
    expect(latest_state).toMatchObject({
      search_keyword: "保留搜索",
      visible_items: prev_rows,
      dialog_state: {
        open: true,
        target_row_id: "1",
        pending: false,
        draft_item: { dst: "保留草稿" },
      },
    });
    expect(push_toast_mock).toHaveBeenCalledWith(expect.any(String), error);
  });

  it("sync 未就绪锁弹窗；全量首刷仅等列表而面板后台预热；连续 delta 合并刷新，noop 与 prompts 变更不重查", async () => {
    vi.useFakeTimers();
    const sync_defer = Promise.withResolvers<ReturnType<typeof make_sync_state>>();
    const list_defer = Promise.withResolvers<ReturnType<typeof make_list_view>>();
    const panel_defer = Promise.withResolvers<ReturnType<typeof make_filter_panel>>();
    const followup_sync = Promise.withResolvers<ReturnType<typeof make_sync_state>>();

    client_fixture.sync_proofreading_cache
      .mockReturnValueOnce(sync_defer.promise)
      .mockReturnValueOnce(followup_sync.promise);
    client_fixture.build_proofreading_list_view.mockReturnValueOnce(list_defer.promise);
    client_fixture.build_proofreading_filter_panel.mockReturnValueOnce(panel_defer.promise);
    client_fixture.read_proofreading_list_window.mockResolvedValue({
      view_id: "view-1",
      start: 0,
      row_count: 1,
      rows: [make_client_item(1, { dst: "最新译文" })],
    });

    await render_hook();
    await act(async () => {
      latest_state?.open_filter_dialog();
      latest_state?.update_search_keyword("foo");
      vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS);
    });
    expect(latest_state?.filter_dialog_open).toBe(false);
    expect(client_fixture.build_proofreading_list_view).not.toHaveBeenCalled();

    // 放行首刷 sync；期间连发两个 delta 被合并
    await act(async () => sync_defer.resolve(make_sync_state({}, { prompts: 3 })));
    for (const seq of [1, 2]) {
      runtime_fixture.project_change_signal = make_signal(seq, { mode: "delta", itemIds: [1] });
      await render_hook();
    }
    expect(client_fixture.sync_proofreading_cache).toHaveBeenCalledTimes(1);

    // 列表就绪即展示首屏（不必等筛选面板），并触发合并后的 followup sync
    await act(async () =>
      list_defer.resolve(make_list_view(make_client_item(1, { dst: "首屏译文" }))),
    );
    expect(latest_state?.visible_items[0]?.dst).toBe("首屏译文");
    expect(latest_state?.filter_panel.available_outcomes).toEqual([]);
    expect(client_fixture.sync_proofreading_cache).toHaveBeenCalledTimes(2);

    await act(async () => {
      panel_defer.resolve(make_filter_panel());
      followup_sync.resolve(make_sync_state({}, { prompts: 3 }));
    });
    await flush();
    expect(latest_state?.visible_items[0]?.dst).toBe("最新译文");
    expect(latest_state?.filter_panel.available_outcomes).toEqual(["NONE"]);

    // noop 与仅 prompts 变更均不触发重查；打开弹窗复用预热面板
    const sync_calls = client_fixture.sync_proofreading_cache.mock.calls.length;
    const panel_calls = client_fixture.build_proofreading_filter_panel.mock.calls.length;
    runtime_fixture.project_change_signal = make_signal(3, {
      mode: "noop",
      updatedSections: ["proofreading", "task"],
    });
    await render_hook();
    runtime_fixture.project_change_signal = make_signal(4, {
      updatedSections: ["prompts"],
      sectionRevisions: { prompts: 4 },
    });
    await render_hook();
    await act(async () => latest_state?.open_filter_dialog());
    expect(client_fixture.sync_proofreading_cache).toHaveBeenCalledTimes(sync_calls);
    expect(client_fixture.build_proofreading_filter_panel).toHaveBeenCalledTimes(panel_calls);
  });

  it("delta 刷新保留当前列表、多选工作集、打开中的筛选草稿，遇待执行搜索时重建视图", async () => {
    vi.useFakeTimers();
    const two_rows = {
      ...make_list_view(),
      row_count: 2,
      window_rows: [make_client_item(1), make_client_item(2)],
    };
    client_fixture.build_proofreading_list_view.mockResolvedValue(two_rows);
    client_fixture.read_proofreading_list_window.mockResolvedValue({
      view_id: "view-1",
      start: 0,
      row_count: 2,
      rows: two_rows.window_rows.map((r) => ({ ...r, dst: "已更新" })),
    });
    await render_hook();

    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["1", "2"],
        active_row_id: "2",
        anchor_row_id: "1",
      });
      latest_state?.open_filter_dialog();
    });
    await flush();
    act(() =>
      latest_state?.update_filter_dialog_filters({
        ...latest_state!.filter_dialog_filters,
        outcomes: [],
      }),
    );

    // 1. 常规 delta 刷新保留可见列表、多选和弹窗草稿，不重建 view
    const sync_defer = Promise.withResolvers<ReturnType<typeof make_sync_state>>();
    client_fixture.sync_proofreading_cache.mockReturnValueOnce(sync_defer.promise);
    client_fixture.build_proofreading_list_view.mockClear();

    runtime_fixture.project_change_signal = make_signal(1, { mode: "delta", itemIds: [1, 2] });
    await render_hook();
    expect(latest_state?.cache_status).toBe("refreshing");
    expect(latest_state?.visible_items).toHaveLength(2);

    await act(async () => sync_defer.resolve(make_sync_state()));
    await flush();
    expect(client_fixture.build_proofreading_list_view).not.toHaveBeenCalled();
    expect(latest_state).toMatchObject({
      cache_status: "ready",
      selected_row_ids: ["1", "2"],
      active_row_id: "2",
      filter_dialog_open: true,
      filter_dialog_filters: { outcomes: [] },
    });
    expect(latest_state?.visible_items.map((i) => i.dst)).toEqual(["已更新", "已更新"]);

    // 2. 等待 sync 期间输入待执行搜索 -> 刷新完成时改为重建当前查询
    const sync_defer2 = Promise.withResolvers<ReturnType<typeof make_sync_state>>();
    client_fixture.sync_proofreading_cache.mockReturnValueOnce(sync_defer2.promise);
    client_fixture.read_proofreading_list_window.mockClear();
    runtime_fixture.project_change_signal = make_signal(2, { mode: "delta", itemIds: [1] });
    await render_hook();
    act(() => latest_state?.update_search_keyword("needle"));
    await act(async () => sync_defer2.resolve(make_sync_state()));
    await flush();
    expect(client_fixture.read_proofreading_list_window).not.toHaveBeenCalled();
    expect(client_fixture.build_proofreading_list_view).toHaveBeenLastCalledWith(
      expect.objectContaining({ keyword: "needle" }),
    );
  });

  it("搜索防抖、清空搜索/排序收敛选中并滚动，连续切查询丢弃过期结果，查询失败保留旧视图", async () => {
    vi.useFakeTimers();
    await render_hook();
    client_fixture.build_proofreading_list_view.mockClear();

    // 搜索防抖
    act(() => latest_state?.update_search_keyword("needle"));
    await act(async () => vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS - 1));
    expect(client_fixture.build_proofreading_list_view).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    await flush();
    expect(client_fixture.build_proofreading_list_view).toHaveBeenLastCalledWith(
      expect.objectContaining({ keyword: "needle" }),
    );

    // 清空搜索收敛到首个选中条目并携带 window_anchor
    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["1", "3"],
        active_row_id: "3",
        anchor_row_id: "1",
      });
      latest_state?.update_search_keyword("");
      vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS);
    });
    await flush();
    expect(latest_state?.selected_row_ids).toEqual(["1"]);
    expect(latest_state?.scroll_to_row?.row_id).toBe("1");

    // 连续切换 scope/regex 只采纳最新查询，忽略过期响应
    const stale = Promise.withResolvers<ReturnType<typeof make_list_view>>();
    const current = Promise.withResolvers<ReturnType<typeof make_list_view>>();
    client_fixture.build_proofreading_list_view
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);

    await act(async () => {
      latest_state?.update_search_scope("src");
      latest_state?.update_regex(true);
    });
    await act(async () => current.resolve(make_list_view(make_client_item(1, { src: "fresh" }))));
    await flush();
    await act(async () => stale.resolve(make_list_view(make_client_item(1, { src: "stale" }))));
    await flush();
    expect(latest_state?.visible_items[0]?.src).toBe("fresh");

    // 查询失败保留旧视图与选区
    client_fixture.build_proofreading_list_view.mockRejectedValueOnce(new Error("query_failed"));
    await act(async () => latest_state?.update_search_scope("dst"));
    await flush();
    expect(latest_state?.visible_items[0]?.src).toBe("fresh");
    expect(latest_state?.selected_row_ids).toEqual(["1"]);
  });

  it("筛选弹窗防抖刷新面板、刷新开始取消待发防抖、确认等待双查询并在选中被排除时清空选区", async () => {
    vi.useFakeTimers();
    await render_hook();
    await act(async () => latest_state?.open_filter_dialog());
    await flush();
    client_fixture.build_proofreading_filter_panel.mockClear();

    // 输入变更防抖查询面板
    act(() =>
      latest_state?.update_filter_dialog_filters({
        ...latest_state!.filter_dialog_filters,
        outcomes: [],
      }),
    );
    await act(async () => vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS - 1));
    expect(client_fixture.build_proofreading_filter_panel).not.toHaveBeenCalled();

    // 此时发起缓存全量刷新 -> 取消待发防抖，完成后按当前筛选重算
    const refresh_defer = Promise.withResolvers<ReturnType<typeof make_sync_state>>();
    client_fixture.sync_proofreading_cache.mockReturnValueOnce(refresh_defer.promise);
    runtime_fixture.project_change_signal = make_signal(1, { mode: "full" });
    await render_hook();
    await act(async () => vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS));
    expect(client_fixture.build_proofreading_filter_panel).not.toHaveBeenCalled();

    await act(async () => refresh_defer.resolve(make_sync_state()));
    await flush();
    expect(client_fixture.build_proofreading_filter_panel).toHaveBeenCalledTimes(1);

    // 确认筛选等待列表+面板完成才关闭，且选区不在结果中时清空选区
    const list_defer = Promise.withResolvers<ReturnType<typeof make_list_view>>();
    const panel_defer = Promise.withResolvers<ReturnType<typeof make_filter_panel>>();
    client_fixture.build_proofreading_list_view.mockReturnValueOnce(list_defer.promise);
    client_fixture.build_proofreading_filter_panel.mockReturnValueOnce(panel_defer.promise);

    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["2", "3"],
        active_row_id: "3",
        anchor_row_id: "2",
      });
      latest_state?.open_filter_dialog();
    });
    await flush();

    let confirming!: Promise<void>;
    await act(async () => {
      confirming = latest_state!.confirm_filter_dialog_filters();
      await Promise.resolve();
    });
    expect(latest_state?.filter_dialog_open).toBe(true);

    await act(async () => {
      list_defer.resolve(make_list_view(make_client_item(1)));
      panel_defer.resolve(make_filter_panel());
      await confirming;
    });
    await flush();
    expect(latest_state).toMatchObject({
      filter_dialog_open: false,
      selected_row_ids: [],
      scroll_to_row: null,
    });
  });

  it("文件选择与内容筛选解耦，导航查找意图重置旧筛选，跨路由与项目切换遵循默认/显式筛选语义", async () => {
    client_fixture.sync_proofreading_cache.mockResolvedValue(
      make_sync_state({ glossary_entry_ids: ["magic"] }),
    );
    await render_hook();

    // 1. 显式文件选择独立于内容筛选确认
    await act(async () =>
      latest_state?.update_file_selection({
        mode: "selected",
        values: [{ file_path: "chapter01.txt", internal_file_path: null }],
      }),
    );
    await act(async () => latest_state?.open_filter_dialog());
    await flush();
    await act(async () => latest_state?.confirm_filter_dialog_filters());
    expect(latest_state?.file_selection).toEqual({
      mode: "selected",
      values: [{ file_path: "chapter01.txt", internal_file_path: null }],
    });

    // 2. 未改动默认筛选重进时跟随最新默认术语；同时跨路由恢复搜索/排序/选中
    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["1", "3"],
        active_row_id: "3",
        anchor_row_id: "1",
      });
      latest_state?.update_search_keyword("foo");
      latest_state?.apply_table_sort_state({ column_id: "src", direction: "descending" });
    });
    await unmount_page();
    runtime_fixture.project_change_signal = make_signal(1, {
      mode: "full",
      updatedSections: ["quality"],
    });
    client_fixture.sync_proofreading_cache.mockResolvedValue(
      make_sync_state({ glossary_entry_ids: ["magic", "kingdom"] }),
    );
    await render_hook();
    expect(latest_state).toMatchObject({
      search_keyword: "foo",
      sort_state: { column_id: "src", direction: "descending" },
      selected_row_ids: ["1"],
      filter_dialog_filters: { glossary_entry_ids: ["magic", "kingdom"] },
    });

    // 3. 显式清空术语重进仍保持空选择；导航查找意图强制重置回默认筛选
    await act(async () => latest_state?.open_filter_dialog());
    await flush();
    await act(async () => {
      latest_state?.update_filter_dialog_filters({
        ...latest_state!.filter_dialog_filters,
        glossary_entry_ids: [],
      });
      await latest_state?.confirm_filter_dialog_filters();
    });
    await unmount_page();
    await render_hook();
    expect(latest_state?.filter_dialog_filters.glossary_entry_ids).toEqual([]);

    navigation_fixture = {
      proofreading_lookup_intent: { keyword: "^foo$", is_regex: true, scope: "src" },
      clear_proofreading_lookup_intent: vi.fn(() => {
        navigation_fixture.proofreading_lookup_intent = null;
      }),
    };
    await render_hook();
    expect(latest_state).toMatchObject({
      search_keyword: "^foo$",
      search_scope: "src",
      is_regex: true,
    });
    expect(client_fixture.build_proofreading_list_view).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({
          glossary_entry_ids: ["magic", "kingdom"],
          files: { mode: "default" },
        }),
      }),
    );

    // 4. 项目路径切换重置为新项目默认筛选
    runtime_fixture.project_snapshot = { loaded: true, path: "E:/demo/another.lg" };
    await render_hook();
    expect(latest_state?.search_keyword).toBe("");
  });

  it("滚动窗口在刷新时保锚、失效窗口按原范围或当前行恢复，切窗口与写入后不裁剪多选", async () => {
    const expected_win = resolve_prefetched_list_window_bounds({
      range: { start: 300, count: 10 },
      row_count: 1000,
    });
    client_fixture.build_proofreading_list_view.mockImplementation(async (q) => ({
      ...make_list_view(),
      row_count: 1000,
      window_start: q.window_start,
      window_rows: [make_client_item(1), make_client_item(2)],
    }));
    client_fixture.read_proofreading_list_window.mockImplementation(async (q) => ({
      view_id: q.view_id,
      start: q.start,
      row_count: 1000,
      rows: [make_client_item(q.start)],
    }));
    await render_hook();

    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["1", "2"],
        active_row_id: "2",
        anchor_row_id: "1",
      });
      latest_state?.read_visible_range({ start: 300, count: 10 });
    });
    await flush();
    expect(latest_state?.selected_row_ids).toEqual(["1", "2"]);

    // 1. delta 刷新复用当前预取窗口并更新 preserve_scroll_anchor
    client_fixture.build_proofreading_list_view.mockClear();
    runtime_fixture.project_change_signal = make_signal(1, { mode: "delta", itemIds: [1] });
    await render_hook();
    expect(client_fixture.build_proofreading_list_view).not.toHaveBeenCalled();
    expect(client_fixture.read_proofreading_list_window).toHaveBeenLastCalledWith({
      view_id: "view-1",
      ...expected_win,
    });
    expect(latest_state?.preserve_scroll_anchor.revision).toBeGreaterThan(0);

    // 2. 窗口失效（如文件重排）自动重建视图
    client_fixture.read_proofreading_list_window.mockResolvedValueOnce({
      view_id: "",
      start: 0,
      row_count: 0,
      rows: [],
    });
    runtime_fixture.project_change_signal = make_signal(2, {
      mode: "full",
      updatedSections: ["files"],
    });
    await render_hook();
    expect(client_fixture.build_proofreading_list_view).toHaveBeenCalledTimes(1);

    // 3. 批量状态写入后的刷新不破坏包含目标行的多选
    await act(async () => {
      latest_state?.request_set_translation_status_row_ids(["1", "2"], "PROCESSED", "2");
    });
    await flush();
    runtime_fixture.project_change_signal = make_signal(3, { mode: "delta", itemIds: [2] });
    await render_hook();
    expect(latest_state?.selected_row_ids).toEqual(["1", "2"]);
  });

  it("清空译文与清空并重置状态按后端实际变更计数提示，重翻任务快照驱动行级重翻状态", async () => {
    await render_hook();

    // 1. 清空译文（含无变化 0 条与清空并重置状态 2 条）
    vi.mocked(api_fetch)
      .mockResolvedValueOnce({ accepted: true, changes: [] })
      .mockResolvedValueOnce({
        accepted: true,
        changes: [
          {
            type: "project.changed",
            projectId: "project",
            eventId: "c-1",
            source: "proofreading_apply_item_changes",
            projectPath: "E:/demo/sample.lg",
            projectRevision: 1,
            sectionRevisions: { items: 8, proofreading: 2 },
            updatedSections: ["items", "proofreading"],
            items: { mode: "delta", changedIds: [1, 2] },
            qualityStatisticsScope: "all",
          },
        ],
      });

    await act(async () => latest_state?.request_clear_translation_row_ids(["1", "2"]));
    await act(async () => latest_state?.confirm_pending_confirmation("clear-translations"));
    expect(toast_fixture_last_msg()).toBe("已清空 0 条译文");

    await act(async () => latest_state?.request_clear_translation_row_ids(["1", "2"]));
    await act(async () =>
      latest_state?.confirm_pending_confirmation("clear-translations-and-reset-status"),
    );
    expect(api_fetch).toHaveBeenLastCalledWith("/api/proofreading/translations/clear", {
      item_ids: [1, 2],
      reset_status: true,
      expected_section_revisions: { items: 7, proofreading: 1 },
    });
    expect(toast_fixture_last_msg()).toBe("已清空 2 条译文并重置状态");

    // 2. 重翻回执同步任务快照并驱动 retranslating_row_ids
    const accepted_task = {
      ...create_batch_task_snapshot("retranslate", "translation", "standalone"),
      status: "running" as const,
      translation: { operation: "retranslate" as const, pending_item_ids: [1] },
    };
    const payload = {
      accepted: true,
      batch_tasks: {
        ...empty_batch_task_list_snapshot(),
        activity: {
          id: accepted_task.run_id,
          start_time: 0,
          usage: { input_tokens: 0, reasoning_tokens: 0, output_tokens: 0 },
        },
        tasks: [accepted_task],
      },
    };
    vi.mocked(api_fetch).mockResolvedValueOnce(payload);
    await act(async () => latest_state?.request_retranslate_row_ids(["2", "1", "2"]));
    await act(async () => latest_state?.confirm_pending_confirmation("retranslate"));
    expect(api_fetch).toHaveBeenLastCalledWith("/api/batch-translation/start", {
      operation: "retranslate",
      scope: { kind: "items", item_ids: [2, 1] },
    });
    await render_hook();
    expect(latest_state?.retranslating_row_ids).toEqual(["1"]);
  });

  it("同步失败收口错误提示，工程卸载与切换废弃在途刷新与原始数据请求", async () => {
    // 1. 同步失败进入 error 并弹错
    client_fixture.sync_proofreading_cache.mockRejectedValueOnce(new Error("init_failed"));
    await render_hook();
    expect(latest_state?.cache_status).toBe("error");
    expect(push_toast_mock).toHaveBeenCalledWith("app.feedback.refresh_failed", expect.any(Error));

    // 2. 切换工程废弃在途原始数据请求并关闭弹窗
    client_fixture.sync_proofreading_cache.mockResolvedValue(make_sync_state());
    runtime_fixture.project_change_signal = make_signal(1, { mode: "full" });
    await render_hook();
    await act(async () => latest_state?.open_edit_dialog("1"));
    const raw_defer = Promise.withResolvers<ProjectItemPublicRecord>();
    client_fixture.read_proofreading_raw_item.mockReturnValueOnce(raw_defer.promise);
    let reading!: Promise<void>;
    act(() => {
      reading = latest_state!.open_dialog_view("raw-data");
    });

    const sync_defer = Promise.withResolvers<ReturnType<typeof make_sync_state>>();
    client_fixture.sync_proofreading_cache.mockReturnValueOnce(sync_defer.promise);
    runtime_fixture.project_snapshot = { loaded: true, path: "E:/demo/another.lg" };
    await render_hook();
    await act(async () => {
      raw_defer.resolve(make_project_item({ dst: "旧工程译文" }));
      await reading;
    });
    expect(latest_state?.dialog_state).toMatchObject({ open: false, target_row_id: null });

    // 3. 工程卸载废弃在途刷新
    runtime_fixture.project_snapshot = { loaded: false, path: "" };
    await render_hook();
    await act(async () => sync_defer.resolve(make_sync_state()));
    await flush();
    expect(latest_state).toMatchObject({ cache_status: "idle", settled_project_path: "" });
  });

  it("回切复用已加载窗口，补查未执行的搜索，跨多次变更时保留旧窗口直到重建完成", async () => {
    const { sync_proofreading_cache, build_proofreading_list_view } = client_fixture;
    // 空结果已可用，但统计尚未返回就离页。
    build_proofreading_list_view.mockResolvedValueOnce({
      ...make_list_view(),
      row_count: 0,
      window_rows: [],
    });
    client_fixture.build_proofreading_filter_panel.mockReturnValueOnce(new Promise(() => {}));
    await render_hook();
    await unmount_page();
    await render_hook();
    expect(latest_state).toMatchObject({ has_list_view: true, visible_row_count: 0 });
    expect(build_proofreading_list_view).toHaveBeenCalledOnce();
    await act(async () => latest_state?.open_filter_dialog());
    expect(latest_state?.filter_panel.available_outcomes).toEqual(["NONE"]);
    await act(async () => latest_state?.close_filter_dialog());

    // 搜索尚在防抖时离页，回切只补查列表。
    await act(async () => latest_state?.update_search_keyword("pending"));
    await unmount_page();
    await render_hook();
    expect(build_proofreading_list_view).toHaveBeenLastCalledWith(
      expect.objectContaining({ keyword: "pending" }),
    );
    expect(sync_proofreading_cache).toHaveBeenCalledOnce();

    // 单次增量只刷新原窗口。
    await unmount_page();
    runtime_fixture.project_change_signal = make_signal(1, { mode: "delta", itemIds: [1] });
    await render_hook();
    expect(client_fixture.read_proofreading_list_window).toHaveBeenCalledOnce();

    // 最后一条增量不能掩盖更早的质量规则失效。
    await unmount_page();
    const sync = Promise.withResolvers<ReturnType<typeof make_sync_state>>();
    sync_proofreading_cache.mockReturnValueOnce(sync.promise);
    build_proofreading_list_view.mockResolvedValueOnce(
      make_list_view(make_client_item(1, { dst: "已刷新译文" })),
    );
    runtime_fixture.project_change_signal = {
      ...make_signal(3, { mode: "delta", itemIds: [1] }),
      sectionSeqs: { quality: 2, items: 3 },
    };
    await render_hook();
    expect(latest_state?.visible_items[0]?.dst).toBe("bar-1");
    await act(async () => sync.resolve(make_sync_state()));
    expect(latest_state?.visible_items[0]?.dst).toBe("已刷新译文");
  });

  it("StrictMode 重放仍完成冷加载、防抖搜索补查与离线增量刷新", async () => {
    // 1. 冷加载不被 StrictMode 模拟卸载卡死
    await render_hook({ strict: true });
    expect(latest_state).toMatchObject({
      cache_status: "ready",
      is_refreshing: false,
      has_list_view: true,
    });

    // 2. 防抖期间离页，StrictMode 回切后补查最新搜索词
    await act(async () => latest_state?.update_search_keyword("strict-query"));
    await unmount_page();
    await render_hook({ strict: true });
    expect(client_fixture.build_proofreading_list_view).toHaveBeenLastCalledWith(
      expect.objectContaining({ keyword: "strict-query" }),
    );
    expect(latest_state?.cache_status).toBe("ready");

    // 3. 离页单次增量变更，StrictMode 回切后仍能完成窗口补刷并回到就绪态
    await unmount_page();
    runtime_fixture.project_change_signal = make_signal(1, { mode: "delta", itemIds: [1] });
    await render_hook({ strict: true });
    expect(latest_state).toMatchObject({
      cache_status: "ready",
      is_refreshing: false,
      has_list_view: true,
    });
    expect(client_fixture.read_proofreading_list_window).toHaveBeenCalled();
  });

  function toast_fixture_last_msg(): unknown {
    return push_toast_mock.mock.lastCall?.[1];
  }
});
