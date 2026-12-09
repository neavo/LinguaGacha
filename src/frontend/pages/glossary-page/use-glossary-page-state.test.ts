import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INPUT_QUERY_DEBOUNCE_MS } from "@frontend/widgets/interactions/use-debounce";
import type { QualityRuleStatisticsCacheSnapshot } from "@frontend/app/session/quality-rule-statistics-store";
import { useGlossaryPageState } from "./use-glossary-page-state";
import type { GlossaryEntry } from "./types";

const page_ui = new Map<string, unknown>();

const {
  api_fetch_mock,
  push_toast_mock,
  read_quality_rule_snapshot_mock,
  navigate_to_route_mock,
  push_proofreading_lookup_intent_mock,
} = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_toast_mock: vi.fn(),
  read_quality_rule_snapshot_mock: vi.fn(),
  navigate_to_route_mock: vi.fn(),
  push_proofreading_lookup_intent_mock: vi.fn(),
}));

function make_entry(
  entry_id: string,
  src: string,
  dst: string,
  info = "水果",
  case_sensitive = false,
): GlossaryEntry {
  return { entry_id, src, dst, info, case_sensitive };
}

const DEFAULT_APPLE = make_entry("苹果::0", "苹果", "Apple");

const run_state = {
  project: { path: "E:/demo/sample.lg", loaded: true },
  files: {},
  quality: {
    glossary: { entries: [DEFAULT_APPLE], enabled: true, mode: "custom", revision: 1 },
    pre_replacement: { entries: [], enabled: false, mode: "off", revision: 0 },
    post_replacement: { entries: [], enabled: false, mode: "off", revision: 0 },
    text_preserve: { entries: [], enabled: false, mode: "off", revision: 0 },
  },
  prompts: { translation: { text: "", enabled: false, revision: 0 } },
  proofreading: { revision: 0 },
  revisions: { projectRevision: 1, sections: { quality: 1 } },
};

const project_store_listeners = new Set<() => void>();
const project_store = {
  subscribe: (listener: () => void) => {
    project_store_listeners.add(listener);
    return () => project_store_listeners.delete(listener);
  },
  getState: () => run_state,
};

const committed_quality = new WeakMap<object, typeof run_state.quality>();
let current_statistics_cache: QualityRuleStatisticsCacheSnapshot;
let runtime_snapshot: { revision: number; owner: "batch_translation" | "agent" | null };
let project_change_seq = 0;

function notify_store(): void {
  project_change_seq += 1;
  for (const listener of project_store_listeners) listener();
}

function apply_write_result(result: {
  changes?: Array<{ projectPath?: string; sectionRevisions?: { quality?: number } }>;
}): void {
  for (const change of result.changes ?? []) {
    if (change.projectPath !== run_state.project.path) continue;
    const quality = committed_quality.get(change);
    if (!quality) continue;
    run_state.quality = quality;
    run_state.revisions.sections.quality =
      change.sectionRevisions?.quality ?? run_state.revisions.sections.quality;
    notify_store();
  }
}

function make_glossary_write(
  entries: GlossaryEntry[],
  revision = 2,
  enabled = run_state.quality.glossary.enabled,
  project_path = "E:/demo/sample.lg",
) {
  const result = {
    accepted: true,
    changes: [
      {
        source: "quality_rule_update",
        projectPath: project_path,
        projectRevision: revision,
        updatedSections: ["quality"],
        sectionRevisions: { quality: revision },
        qualityStatisticsScope: "all",
        eventId: `test-${revision}`,
      },
    ],
  };
  committed_quality.set(result.changes[0]!, {
    ...run_state.quality,
    glossary: { ...run_state.quality.glossary, entries, enabled, revision },
  });
  return result;
}

function make_stats(
  args: Partial<QualityRuleStatisticsCacheSnapshot> = {},
): QualityRuleStatisticsCacheSnapshot {
  return {
    phase: "current",
    entry_ids: ["苹果::0"],
    hits_by_entry_id: { "苹果::0": 1 },
    subset_parents_by_entry_id: { "苹果::0": [] },
    last_error: null,
    ...args,
  };
}

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
  report_renderer_error: vi.fn(async () => undefined),
}));
vi.mock("@frontend/features/quality-rule-editor/quality-rule-api-client", async (import_actual) => {
  const actual =
    await import_actual<
      typeof import("@frontend/features/quality-rule-editor/quality-rule-api-client")
    >();
  return {
    ...actual,
    createQualityRuleApi: (req: Parameters<typeof actual.createQualityRuleApi>[0]) => ({
      ...actual.createQualityRuleApi(req),
      read_quality_rule_snapshot: read_quality_rule_snapshot_mock,
    }),
  };
});
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({
    navigate_to_route: navigate_to_route_mock,
    push_proofreading_lookup_intent: push_proofreading_lookup_intent_mock,
  }),
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    active_project: { pageUi: page_ui },
    project_snapshot: run_state.project,
    project_session_status: "ready",
    project_change_signal: {
      seq: project_change_seq,
      reason: "test",
      updated_sections: ["quality"],
      results: [],
    },
    project_store,
    settings_snapshot: {},
    apply_settings_snapshot: vi.fn(),
    commit_project_write: vi.fn(async (request) => {
      const payload = await request.run();
      const write_result = {
        accepted: true,
        changes: Array.isArray(payload.changes) ? payload.changes : [],
      };
      await request.prepare?.({ payload, write_result });
      apply_write_result(write_result);
      return { payload, write_result };
    }),
    refresh_project_state: vi.fn(async () => {}),
    runtime_snapshot,
  }),
  useProjectChangeSignal: () => ({
    seq: project_change_seq,
    sectionSeqs: { quality: project_change_seq },
    reason: "test",
    updated_sections: ["quality"],
    results: [],
  }),
  useRuntimeSnapshot: () => runtime_snapshot,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast_mock,
  push_toast: push_toast_mock,
}));
vi.mock("@frontend/app/session/quality-rule-statistics-context", () => ({
  useQualityRuleStatistics: () => current_statistics_cache,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

function Probe(props: {
  render_version: number;
  on_ready: (state: ReturnType<typeof useGlossaryPageState>) => void;
}): null {
  const state = useGlossaryPageState();
  useEffect(() => {
    props.on_ready(state);
  }, [props, state]);
  return null;
}

describe("useGlossaryPageState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest_state: ReturnType<typeof useGlossaryPageState> | null = null;
  let render_version = 0;

  beforeEach(() => {
    page_ui.clear();
    project_store_listeners.clear();
    api_fetch_mock.mockReset();
    push_toast_mock.mockReset();
    navigate_to_route_mock.mockReset();
    push_proofreading_lookup_intent_mock.mockReset();
    read_quality_rule_snapshot_mock.mockReset().mockImplementation(async () => ({
      projectPath: run_state.project.path,
      sectionRevisions: { ...run_state.revisions.sections },
      qualityRule: run_state.quality.glossary,
    }));
    run_state.project = { path: "E:/demo/sample.lg", loaded: true };
    run_state.quality.glossary = {
      entries: [DEFAULT_APPLE],
      enabled: true,
      mode: "custom",
      revision: 1,
    };
    run_state.revisions.sections.quality = 1;
    current_statistics_cache = make_stats();
    runtime_snapshot = { revision: 0, owner: null };
    project_change_seq = 0;
    render_version = 0;
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    latest_state = null;
    vi.useRealTimers();
  });

  async function rerender_probe(): Promise<void> {
    render_version += 1;
    project_change_seq += 1;
    await act(async () => {
      root?.render(
        createElement(Probe, {
          render_version,
          on_ready: (state) => {
            latest_state = state;
          },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function mount_probe(): Promise<void> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await rerender_probe();
  }

  it("开关沿用快照旧 revision、静默切换并在失败时回滚报错", async () => {
    await mount_probe();
    run_state.revisions.sections.quality = 9;
    api_fetch_mock
      .mockResolvedValueOnce(make_glossary_write([DEFAULT_APPLE], 2, false))
      .mockRejectedValueOnce(new Error("保存失败"));

    await act(async () => latest_state?.update_enabled(false));
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/quality/rules/update", {
      rule_type: "glossary",
      expected_section_revisions: { quality: 1 },
      meta: { enabled: false },
    });
    expect(latest_state?.enabled).toBe(false);
    expect(push_toast_mock).not.toHaveBeenCalled();

    await act(async () => latest_state?.update_enabled(true));
    expect(latest_state?.enabled).toBe(false);
    expect(push_toast_mock).toHaveBeenCalledWith(expect.anything(), expect.any(Error));
  });

  it("命中统计驱动 hit 排序：空快照不排、刷新中沿用旧结果、仅改译文保留统计", async () => {
    const banana = make_entry("香蕉::1", "香蕉", "Banana");
    const pear = make_entry("梨::2", "梨", "Pear");
    run_state.quality.glossary.entries = [DEFAULT_APPLE, banana, pear];
    current_statistics_cache = make_stats({
      phase: "empty",
      entry_ids: null,
      hits_by_entry_id: {},
      subset_parents_by_entry_id: {},
    });
    await mount_probe();

    await act(async () => {
      latest_state?.table.apply_table_sort_state({ column_id: "hit", direction: "descending" });
    });
    expect(latest_state?.hit_sort_available).toBe(false);
    expect(latest_state?.table.filtered_entries.map((e) => e.entry_id)).toEqual([
      "苹果::0",
      "香蕉::1",
      "梨::2",
    ]);

    // 预热完成后按命中降序
    current_statistics_cache = make_stats({
      entry_ids: ["苹果::0", "香蕉::1", "梨::2"],
      hits_by_entry_id: { "苹果::0": 3, "香蕉::1": 1, "梨::2": 5 },
    });
    await rerender_probe();
    expect(latest_state?.hit_ready).toBe(true);
    expect(latest_state?.table.filtered_entries.map((e) => e.entry_id)).toEqual([
      "梨::2",
      "苹果::0",
      "香蕉::1",
    ]);

    // 仅修改译文/说明时保留 ready 与 badge
    const edited_apple = make_entry("苹果::0", "苹果", "Malus", "新说明");
    api_fetch_mock.mockResolvedValueOnce(make_glossary_write([edited_apple, banana, pear], 2));
    await act(async () => latest_state?.editing.open_edit_dialog("苹果::0"));
    await act(async () =>
      latest_state?.editing.update_dialog_draft({ dst: "Malus", info: "新说明" }),
    );
    await act(async () => latest_state?.editing.save_dialog_entry());
    expect(latest_state?.hit_ready).toBe(true);
    expect(latest_state?.hit_badge_by_entry_id["苹果::0"]?.hits).toBe(3);

    // 删除条目后统计进入 running，仍保留 hit 排序和旧命中数
    api_fetch_mock.mockResolvedValueOnce(make_glossary_write([edited_apple, banana], 3));
    await act(async () => {
      latest_state?.table.apply_table_selection({
        selected_row_ids: ["梨::2"],
        active_row_id: "梨::2",
        anchor_row_id: "梨::2",
      });
    });
    await act(async () => latest_state?.editing.delete_selected_entries());
    await act(async () => latest_state?.editing.confirm_pending_action());
    current_statistics_cache = { ...current_statistics_cache, phase: "running" };
    await rerender_probe();

    expect(latest_state?.hit_ready).toBe(false);
    expect(latest_state?.hit_sort_available).toBe(true);
    expect(latest_state?.table.filtered_entries.map((e) => e.entry_id)).toEqual([
      "苹果::0",
      "香蕉::1",
    ]);
    expect(latest_state?.hit_badge_by_entry_id["苹果::0"]?.hits).toBe(3);
  });

  it("新增条目乐观关窗提交；新增与编辑撞重复原文时经确认覆盖合并", async () => {
    const banana = make_entry("qr:banana", "香蕉", "Banana");
    run_state.quality.glossary.entries = [DEFAULT_APPLE, banana];
    await mount_probe();

    // 1. 新增撞已有原文 -> 关编辑窗、弹重复确认、覆盖改写已有条目
    const merged = make_entry("苹果::0", "苹果", "Malus", "新说明");
    api_fetch_mock.mockResolvedValueOnce(make_glossary_write([merged, banana], 2));
    await act(async () => latest_state?.editing.open_create_dialog());
    await act(async () =>
      latest_state?.editing.update_dialog_draft({ src: "苹果", dst: "Malus", info: "新说明" }),
    );
    await act(async () => latest_state?.editing.save_dialog_entry());
    expect(latest_state?.editing.dialog_state.open).toBe(false);
    expect(latest_state?.editing.import_confirm_state).toMatchObject({
      open: true,
      duplicate_count: 1,
    });
    expect(api_fetch_mock).not.toHaveBeenCalled();

    await act(async () => latest_state?.editing.import_duplicate_overwrite());
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/quality/rules/update",
      expect.objectContaining({ entries: [merged, banana] }),
    );

    // 2. 编辑香蕉改名为苹果 -> 覆盖后删除被合并的香蕉条目
    const merged_again = make_entry("苹果::0", "苹果", "Red Apple", "合并说明");
    api_fetch_mock.mockResolvedValueOnce(make_glossary_write([merged_again], 3));
    await act(async () => latest_state?.editing.open_edit_dialog("qr:banana"));
    await act(async () =>
      latest_state?.editing.update_dialog_draft({
        src: "苹果",
        dst: "Red Apple",
        info: "合并说明",
      }),
    );
    await act(async () => latest_state?.editing.save_dialog_entry());
    await act(async () => latest_state?.editing.import_duplicate_overwrite());
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/quality/rules/update",
      expect.objectContaining({ entries: [merged_again] }),
    );

    // 3. 新增非重复条目携带短身份且回包前即关闭弹窗
    api_fetch_mock.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => latest_state?.editing.open_create_dialog());
    await act(async () =>
      latest_state?.editing.update_dialog_draft({ src: "梨", dst: "Pear", info: "水果" }),
    );
    await act(async () => {
      void latest_state?.editing.save_dialog_entry();
      await Promise.resolve();
    });
    expect(latest_state?.editing.dialog_state.open).toBe(false);
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/quality/rules/update",
      expect.objectContaining({
        entries: [
          merged_again,
          expect.objectContaining({ entry_id: expect.any(String), src: "梨" }),
        ],
      }),
    );
  });

  it("SSE 早于 HTTP 回包时最终由 commit 回灌，项目切换后忽略旧项目迟到回包", async () => {
    await mount_probe();
    const banana = make_entry("qr:banana", "香蕉", "Banana");
    const first_write = make_glossary_write([DEFAULT_APPLE, banana], 2);
    let resolve_first!: (v: typeof first_write) => void;
    api_fetch_mock.mockReturnValueOnce(new Promise<typeof first_write>((r) => (resolve_first = r)));

    await act(async () => latest_state?.editing.open_create_dialog());
    await act(async () =>
      latest_state?.editing.update_dialog_draft({ src: "香蕉", dst: "Banana", info: "水果" }),
    );
    let first_save!: Promise<void>;
    await act(async () => {
      first_save = latest_state?.editing.save_dialog_entry() ?? Promise.resolve();
      await Promise.resolve();
    });
    // SSE 先到达时不破坏冻结快照，待 HTTP commit 完成后展示新条目
    await act(async () => apply_write_result(first_write));
    expect(latest_state?.table.filtered_entries.map((e) => e.entry.src)).toEqual(["苹果"]);
    await act(async () => {
      resolve_first(first_write);
      await first_save;
    });
    expect(latest_state?.table.filtered_entries.map((e) => e.entry.src)).toEqual(["苹果", "香蕉"]);

    // 发起第二次保存并在回包前切换到新项目，旧回包不得污染新项目结果
    const stale_write = make_glossary_write(
      [DEFAULT_APPLE, banana, make_entry("qr:stale", "旧词", "Stale")],
      3,
    );
    let resolve_stale!: (v: typeof stale_write) => void;
    api_fetch_mock.mockReturnValueOnce(new Promise<typeof stale_write>((r) => (resolve_stale = r)));
    await act(async () => latest_state?.editing.open_create_dialog());
    await act(async () =>
      latest_state?.editing.update_dialog_draft({ src: "旧词", dst: "Stale", info: "" }),
    );
    let stale_save!: Promise<void>;
    await act(async () => {
      stale_save = latest_state?.editing.save_dialog_entry() ?? Promise.resolve();
      await Promise.resolve();
    });

    const orange = make_entry("qr:orange", "橘子", "Orange");
    await act(async () => {
      run_state.project.path = "E:/demo/other.lg";
      run_state.quality.glossary = {
        entries: [orange],
        enabled: true,
        mode: "custom",
        revision: 1,
      };
      run_state.revisions.sections.quality = 1;
      notify_store();
    });
    await rerender_probe();
    await act(async () => {
      resolve_stale(stale_write);
      await stale_save;
    });
    expect(latest_state?.table.filtered_entries.map((e) => e.entry.src)).toEqual(["橘子"]);
  });

  it("导入重复术语支持取消、覆盖空值及确认前快照变更时重算跳过写入", async () => {
    await mount_probe();
    const import_dup = { src: "苹果", dst: "", info: "", case_sensitive: false };
    const import_new = make_entry("香蕉::2", "香蕉", "Banana");

    // 1. 取消不写入
    api_fetch_mock.mockResolvedValueOnce({ entries: [import_dup] });
    await act(async () => latest_state?.editing.import_entries_from_path("E:/demo/glossary.json"));
    await act(async () => latest_state?.editing.close_import_duplicate_confirm());
    expect(latest_state?.editing.import_confirm_state.open).toBe(false);
    expect(api_fetch_mock).toHaveBeenCalledTimes(1);

    // 2. 覆盖允许用空字段改写旧值
    const cleared_apple = make_entry("苹果::0", "苹果", "", "");
    api_fetch_mock
      .mockResolvedValueOnce({ entries: [import_dup] })
      .mockResolvedValueOnce(make_glossary_write([cleared_apple], 2));
    await act(async () => latest_state?.editing.import_entries_from_path("E:/demo/glossary.json"));
    await act(async () => latest_state?.editing.import_duplicate_overwrite());
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/quality/rules/update", {
      rule_type: "glossary",
      expected_section_revisions: { quality: 1 },
      entries: [cleared_apple],
    });

    // 3. 弹出确认框期间后端新增「梨」，跳过提交时基于最新快照与 revision 重算
    const pear = make_entry("梨::1", "梨", "Pear");
    api_fetch_mock
      .mockResolvedValueOnce({ entries: [import_dup, import_new] })
      .mockResolvedValueOnce(make_glossary_write([cleared_apple, pear, import_new], 4));
    await act(async () => latest_state?.editing.import_entries_from_path("E:/demo/glossary.json"));
    run_state.quality.glossary = {
      ...run_state.quality.glossary,
      entries: [cleared_apple, pear],
      revision: 3,
    };
    run_state.revisions.sections.quality = 3;
    await rerender_probe();

    await act(async () => latest_state?.editing.import_duplicate_skip());
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/quality/rules/update", {
      rule_type: "glossary",
      expected_section_revisions: { quality: 3 },
      entries: [cleared_apple, pear, import_new],
    });
  });

  it("防抖筛选在结构性替换后重算且不错配，导入保存失败保留冻结成员，跨路由恢复状态并支持查出处", async () => {
    vi.useFakeTimers();
    const hp = make_entry("qr:hp", "HP", "生命值", "属性", true);
    const banana = make_entry("香蕉::1", "香蕉", "Banana");
    run_state.quality.glossary.entries = [DEFAULT_APPLE, banana, hp];
    await mount_probe();

    // 命中徽章查询出处固定走大小写不敏感的源字段查询并跳转校对页
    await act(async () => latest_state?.query_entry_source_from_hit("qr:hp"));
    expect(push_proofreading_lookup_intent_mock).toHaveBeenCalledWith({
      keyword: "HP",
      is_regex: false,
      scope: "src",
    });
    expect(navigate_to_route_mock).toHaveBeenCalledWith("proofreading");

    // 关键词防抖生效，外部追加匹配项时保持冻结，导入失败后仍维持冻结结果
    act(() => latest_state?.table.update_filter_keyword("苹果"));
    await act(async () => vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS - 1));
    expect(latest_state?.table.filtered_entries).toHaveLength(3);
    await act(async () => vi.advanceTimersByTime(1));
    expect(latest_state?.table.filtered_entries.map((e) => e.entry.src)).toEqual(["苹果"]);

    run_state.quality.glossary = {
      ...run_state.quality.glossary,
      entries: [DEFAULT_APPLE, make_entry("苹果派::1", "苹果派", "Apple pie")],
      revision: 2,
    };
    run_state.revisions.sections.quality = 2;
    await rerender_probe();
    expect(latest_state?.table.filtered_entries.map((e) => e.entry.src)).toEqual(["苹果"]);

    api_fetch_mock
      .mockResolvedValueOnce({ entries: [banana] })
      .mockRejectedValueOnce(new Error("保存失败"));
    await act(async () => latest_state?.editing.import_entries_from_path("E:/demo/glossary.json"));
    expect(latest_state?.table.filtered_entries.map((e) => e.entry.src)).toEqual(["苹果"]);

    // 重新进入页面恢复搜索、排序与选中滚动位置
    await act(async () => {
      latest_state?.table.apply_table_sort_state({ column_id: "dst", direction: "descending" });
      latest_state?.table.apply_table_selection({
        selected_row_ids: ["苹果::0"],
        active_row_id: "苹果::0",
        anchor_row_id: "苹果::0",
      });
    });
    await act(async () => root?.render(null));
    await rerender_probe();
    expect(latest_state?.table).toMatchObject({
      filter_state: { keyword: "苹果" },
      sort_state: { column_id: "dst", direction: "descending" },
      selected_entry_ids: ["苹果::0"],
      active_entry_id: "苹果::0",
      restore_scroll_entry_id: "苹果::0",
    });

    // 同长度结构性替换后不会把旧筛选成员错配到新实体
    run_state.quality.glossary = {
      ...run_state.quality.glossary,
      entries: [make_entry("香蕉::0", "香蕉", "Banana"), make_entry("梨::1", "梨", "Pear")],
      revision: 3,
    };
    await rerender_probe();
    expect(latest_state?.table.filtered_entries).toEqual([]);
  });

  it("Agent 运行中锁定写入，筛选、查看与另存预设仍可用", async () => {
    runtime_snapshot = { revision: 1, owner: "agent" };
    await mount_probe();

    expect(latest_state?.readonly).toBe(true);
    expect(latest_state?.table.reorder_disabled).toBe(true);

    act(() => {
      latest_state?.table.update_filter_keyword("苹果");
      latest_state?.editing.open_create_dialog();
      latest_state?.editing.open_edit_dialog("苹果::0");
    });
    expect(latest_state?.table.filter_state.keyword).toBe("苹果");
    expect(latest_state?.editing.dialog_state).toMatchObject({ open: true, mode: "edit" });

    await act(async () => {
      latest_state?.editing.update_dialog_draft({ dst: "Apple readonly" });
      await latest_state?.editing.save_dialog_entry();
      await latest_state?.editing.import_entries_from_path("E:/demo/glossary.json");
    });
    expect(api_fetch_mock).not.toHaveBeenCalled();

    act(() => latest_state?.presets.request_save_preset());
    expect(latest_state?.presets.preset_input_state).toMatchObject({ open: true, mode: "save" });
  });
});
