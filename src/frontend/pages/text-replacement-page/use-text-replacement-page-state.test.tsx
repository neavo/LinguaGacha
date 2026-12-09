import { act } from "react";
import { normalize_setting_snapshot } from "@domain/setting";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createEmptyQualityRuleStatisticsCacheSnapshot } from "@frontend/app/session/quality-rule-statistics-store";
import { useProjectWriteCommitter } from "@frontend/app/state/desktop-project-write";
import type { ProjectWriteResult } from "@shared/project-event";
import type { TextReplacementEntry } from "./types";
import { useTextReplacementPageState } from "./use-text-replacement-page-state";

const page_ui = new Map<string, unknown>();
const api = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
const settings = normalize_setting_snapshot({});
const project = { loaded: true, path: "project.lg" };
let statistics = createEmptyQualityRuleStatisticsCacheSnapshot();
const writes = {
  applyProjectWriteChanges: async () => undefined,
  recovery: {
    report_state_error: vi.fn(),
    refresh_project_state_after_error: async () => undefined,
  },
};

vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: toast,
  push_toast: toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({
    navigate_to_route: vi.fn(),
    push_proofreading_lookup_intent: vi.fn(),
  }),
}));
vi.mock("@frontend/app/session/quality-rule-statistics-context", () => ({
  useQualityRuleStatistics: () => statistics,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    active_project: { pageUi: page_ui },
    project_snapshot: project,
    project_session_status: "ready",
    settings_snapshot: settings,
    commit_project_write: useProjectWriteCommitter(writes),
  }),
  useRuntimeSnapshot: () => ({ revision: 0, owner: null }),
  useProjectChangeSignal: () => ({
    seq: 0,
    sectionSeqs: {},
    reason: "initial",
    updated_sections: [],
    results: [],
  }),
}));

it("pre/post 预设导入保留同源 literal 与 regex 身份并刷新页面事实", async () => {
  const original: TextReplacementEntry = {
    entry_id: "literal",
    src: "hero",
    dst: "勇者",
    regex: false,
    case_sensitive: false,
  };
  const incoming: TextReplacementEntry = {
    entry_id: "regex",
    src: "hero",
    dst: "",
    regex: true,
    case_sensitive: true,
  };

  for (const variant of ["pre", "post"] as const) {
    let entries = [original];
    let revision = 2;
    api.mockReset();
    toast.mockClear();
    writes.recovery.report_state_error.mockClear();
    api.mockImplementation(async (route: string, request: { entries?: TextReplacementEntry[] }) => {
      if (route === "/api/quality/rules/query") {
        return {
          projectPath: project.path,
          sectionRevisions: { quality: revision },
          qualityRule: { enabled: true, mode: "custom", entries, revision },
        };
      }
      if (route === "/api/quality/rules/presets/read") return { entries: [incoming] };
      if (route === "/api/quality/rules/update") {
        entries = structuredClone(request.entries!);
        revision++;
        return {
          accepted: true,
          changes: [
            {
              projectId: "fixture",
              eventId: `quality-${revision}`,
              type: "project.changed",
              source: "quality_rule_update",
              projectPath: project.path,
              projectRevision: revision,
              updatedSections: ["quality"],
              sectionRevisions: { quality: revision },
              qualityStatisticsScope: variant === "pre" ? "all" : "post_replacement",
            },
          ],
        } satisfies ProjectWriteResult;
      }
      throw new Error("Unexpected route: " + route);
    });

    let state!: ReturnType<typeof useTextReplacementPageState>;
    const Probe = () => {
      state = useTextReplacementPageState(variant);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    page_ui.clear();
    try {
      await act(async () => root.render(<Probe />));
      await act(async () => state.editing.apply_preset("builtin:fixture.json"));
      expect(api).toHaveBeenCalledWith("/api/quality/rules/update", {
        rule_type: variant === "pre" ? "pre_replacement" : "post_replacement",
        expected_section_revisions: { quality: 2 },
        entries: [original, incoming],
      });
      expect(state.entries).toEqual([original, incoming]);
      expect(toast).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  }
});

it("保留命中排序意图，按替换文本筛选并按规则组合排序", async () => {
  statistics = createEmptyQualityRuleStatisticsCacheSnapshot();
  const entries: TextReplacementEntry[] = [
    { entry_id: "regex", src: "A", dst: "keep", regex: true, case_sensitive: false },
    { entry_id: "case", src: "B", dst: "keep", regex: false, case_sensitive: true },
    { entry_id: "plain", src: "C", dst: "keep", regex: false, case_sensitive: false },
    { entry_id: "excluded", src: "keep", dst: "other", regex: false, case_sensitive: false },
  ];
  api.mockReset().mockResolvedValue({
    projectPath: project.path,
    sectionRevisions: { quality: 1 },
    qualityRule: { enabled: true, mode: "custom", entries, revision: 1 },
  });
  let state!: ReturnType<typeof useTextReplacementPageState>;
  const Probe = () => {
    state = useTextReplacementPageState("pre");
    return null;
  };
  const root = createRoot(document.createElement("div"));
  page_ui.clear();
  try {
    await act(async () => root.render(<Probe />));
    await act(async () =>
      state.table.apply_filter(
        { keyword: "keep", scope: "dst", is_regex: false },
        { column_id: "rule", direction: "ascending" },
      ),
    );
    expect(state.table.filtered_entries.map((r) => r.entry_id)).toEqual(["plain", "case", "regex"]);
    await act(async () =>
      state.table.apply_table_sort_state({ column_id: "hit", direction: "descending" }),
    );
    statistics = {
      ...statistics,
      phase: "failed",
      entry_ids: entries.map((e) => e.entry_id),
      hits_by_entry_id: { regex: 1, case: 5, plain: 3 },
    };
    await act(async () => root.render(<Probe />));
    expect(state.hit_sort_available).toBe(true);
    expect(state.table.filtered_entries.map((r) => r.entry_id)).toEqual(["case", "plain", "regex"]);
  } finally {
    await act(async () => root.unmount());
    statistics = createEmptyQualityRuleStatisticsCacheSnapshot();
  }
});
