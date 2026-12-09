import { act } from "react";
import { normalize_setting_snapshot } from "@domain/setting";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEmptyQualityRuleStatisticsCacheSnapshot } from "@frontend/app/session/quality-rule-statistics-store";
import { useProjectWriteCommitter } from "@frontend/app/state/desktop-project-write";
import { useTextPreservePageState } from "./use-text-preserve-page-state";
import type { ProjectWriteResult } from "@shared/project-event";

const page_ui = new Map<string, unknown>();

const api = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
const t = (key: string) => key;
const settings = normalize_setting_snapshot({});
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api }));
vi.mock("@frontend/app/feedback/desktop-toast", async (import_actual) => ({
  ...(await import_actual<typeof import("@frontend/app/feedback/desktop-toast")>()),
  push_error_toast: toast,
  push_toast: toast,
  run_modal_progress_toast: async <T,>(args: { task: () => Promise<T> }) => args.task(),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t }),
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({
    navigate_to_route: vi.fn(),
    push_proofreading_lookup_intent: vi.fn(),
  }),
}));
let statistics = createEmptyQualityRuleStatisticsCacheSnapshot();
vi.mock("@frontend/app/session/quality-rule-statistics-context", () => ({
  useQualityRuleStatistics: () => statistics,
}));
const project = { loaded: true, path: "project.lg" };
const writes = {
  applyProjectWriteChanges: async () => undefined,
  recovery: {
    report_state_error: vi.fn(),
    refresh_project_state_after_error: async () => undefined,
  },
};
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

let root: ReturnType<typeof createRoot>;
let state: ReturnType<typeof useTextPreservePageState>;
let release: ReturnType<typeof Promise.withResolvers<void>>;
let updating: Promise<void> | undefined;

/** 页面拥有模式与校验行为；查询、提交和会话状态使用真实实现。 */
function Probe() {
  state = useTextPreservePageState();
  return null;
}
beforeEach(async () => {
  page_ui.clear();
  statistics = createEmptyQualityRuleStatisticsCacheSnapshot();
  let mode = "custom";
  let revision = 1;
  release = Promise.withResolvers<void>();
  updating = undefined;
  api.mockReset();
  toast.mockClear();
  writes.recovery.report_state_error.mockClear();
  api.mockImplementation(async (route: string, request: { meta?: { mode: string } }) => {
    if (route === "/api/quality/rules/query") {
      return {
        projectPath: project.path,
        sectionRevisions: { quality: revision },
        qualityRule: { mode, enabled: true, entries: [], revision },
      };
    }
    if (route === "/api/quality/rules/update") {
      await release.promise;
      mode = request.meta!.mode;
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
            qualityStatisticsScope: "all",
          },
        ],
      } satisfies ProjectWriteResult;
    }
    throw new Error("Unexpected route: " + route);
  });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
});
afterEach(async () => {
  // 即使断言失败也先释放在途请求，再卸载组件。
  await act(async () => {
    release.resolve();
    await updating;
  });
  await act(async () => root.unmount());
});

it("模式切换期间忽略重复点击，响应后读取已提交模式并释放忙碌态", async () => {
  expect(state.mode).toBe("custom");
  api.mockClear();
  await act(async () => {
    updating = state.update_mode("smart");
  });
  await act(async () => state.update_mode("off"));
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/quality/rules/update", {
    rule_type: "text_preserve",
    expected_section_revisions: { quality: 1 },
    meta: { mode: "smart" },
  });
  expect(state.mode_updating).toBe(true);
  await act(async () => {
    release.resolve();
    await updating;
  });
  expect(state.mode).toBe("smart");
  expect(state.mode_updating).toBe(false);
  expect(toast).not.toHaveBeenCalled();
  expect(writes.recovery.report_state_error).not.toHaveBeenCalled();
});

it("非法转义阻止保存，修改备注保留错误，修正规则清除错误", async () => {
  api.mockClear();
  await act(async () => state.editing.open_create_dialog());
  const focus_source = vi.fn();
  await act(async () => state.editing.save_dialog_entry(focus_source));
  expect(focus_source).toHaveBeenCalledOnce();
  expect(state.editing.dialog_state.error_message).toBe(
    "quality_rule_editor.feedback.rule_required",
  );
  expect(api).not.toHaveBeenCalled();
  await act(async () => state.editing.update_dialog_draft({ src: "\\U0001F600", info: "旧写法" }));
  await act(async () => state.editing.save_dialog_entry());
  const regex_error = state.editing.dialog_state.error_message;
  expect(regex_error).toContain("quality_rule_editor.feedback.regex_invalid");
  expect(api).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
  await act(async () => state.editing.update_dialog_draft({ info: "修正说明" }));
  expect(state.editing.dialog_state.error_message).toBe(regex_error);
  await act(async () => state.editing.update_dialog_draft({ src: "valid" }));
  expect(state.editing.dialog_state.error_message).toBeNull();
});

it("按备注筛选，统计未到达和失败时保留命中排序选择", async () => {
  api.mockResolvedValueOnce({
    projectPath: project.path,
    sectionRevisions: { quality: 2 },
    qualityRule: {
      mode: "custom",
      enabled: true,
      revision: 2,
      entries: [
        { entry_id: "a", src: "A", info: "keep" },
        { entry_id: "b", src: "B", info: "keep" },
        { entry_id: "c", src: "keep", info: "other" },
      ],
    },
  });
  await act(async () => state.reload_quality_rule_snapshot());
  const sort = { column_id: "hit", direction: "descending" } as const;
  await act(async () =>
    state.table.apply_filter({ keyword: "keep", scope: "info", is_regex: false }, sort),
  );
  expect(state.table.sort_state).toEqual(sort);
  expect(state.table.filtered_entries.map((row) => row.entry_id)).toEqual(["a", "b"]);
  statistics = {
    ...statistics,
    phase: "failed",
    entry_ids: ["a", "b", "c"],
    hits_by_entry_id: { a: 1, b: 3, c: 10 },
  };
  await act(async () => root.render(<Probe />));
  expect(state.hit_sort_available).toBe(true);
  expect(state.table.filtered_entries.map((row) => row.entry_id)).toEqual(["b", "a"]);
});
