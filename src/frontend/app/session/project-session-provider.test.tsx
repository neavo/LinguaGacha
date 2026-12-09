import { act, type JSX, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectTranslationStatsResponse } from "@shared/project-translation-stats";
import type { ProjectChangeSignal } from "@frontend/app/state/project-change-signal";
import type { TranslationExportFlow } from "@frontend/features/translation-export/use-translation-export-flow";
import type { BatchTask } from "./batch-task/use-batch-task";
import { useProjectTranslationStats } from "./project-translation-stats-context";
import { useTranslationExport } from "./translation-export/translation-export-context";
import { batch_task_metrics, empty_batch_task_list_snapshot } from "@shared/batch-task";
import { ProjectSessionProvider } from "./project-session-provider";

const fixture = vi.hoisted(() => ({
  project: { loaded: true, file_count: 1, path: "E:/first.lg" },
  status: "ready" as "idle" | "warming" | "ready",
  signal: {
    seq: 0,
    sectionSeqs: {},
    reason: "",
    updated_sections: [],
    results: [],
  } as ProjectChangeSignal,
  query: vi.fn(),
  toast: vi.fn(),
  batch_task: null as BatchTask | null,
}));

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    project_snapshot: fixture.project,
    project_session_status: fixture.status,
    settings_snapshot: { translation_save_mode: "PROJECT", translation_fixed_path: "" },
  }),
  useProjectChangeSignal: () => fixture.signal,
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: fixture.query }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: fixture.toast,
  push_toast: fixture.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({ navigate_to_agent: vi.fn() }),
}));
vi.mock("./batch-task/batch-task-recovery-toast", () => ({ BatchTaskRecoveryToast: () => null }));
vi.mock("./batch-task/use-batch-task", () => ({ useBatchTask: () => fixture.batch_task! }));
vi.mock("@frontend/features/translation-export/translation-export-dialog", () => ({
  TranslationExportDialog: ({ state }: TranslationExportFlow) =>
    state.phase === "closed" ? null : <div data-testid="export-dialog" />,
}));

function create_batch_task(): BatchTask {
  return {
    metrics: batch_task_metrics(empty_batch_task_list_snapshot(), 0),
    summary: {
      status_text: "无任务",
      speed_text: null,
      tone: "neutral",
      detail_tooltip_text: "查看详情",
    },
    translation_active: false,
    task_waveform_history: [],
    task_detail_sheet_open: false,
    task_confirm_state: null,
    translation_action_blocked: false,
    open_task_detail_sheet: vi.fn(),
    close_task_detail_sheet: vi.fn(),
    request_start_translation: vi.fn(async () => {}),
    request_task_action_confirmation: vi.fn(),
    confirm_task_action: vi.fn(async () => {}),
    close_task_action_confirmation: vi.fn(),
  };
}

const stats_response = (
  percent: number,
  path = fixture.project.path,
): ProjectTranslationStatsResponse => ({
  projectPath: path,
  stats: {
    total_items: 100,
    completed_count: percent,
    skipped_count: 0,
    pending_count: 100 - percent,
    completion_percent: percent,
  },
});

function StatsConsumer(): JSX.Element {
  return <output>{useProjectTranslationStats()?.completion_percent ?? "pending"}</output>;
}
function ExportEntry(): JSX.Element {
  return <button onClick={useTranslationExport().request_export}>导出</button>;
}

describe("ProjectSessionProvider", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    fixture.project = { loaded: true, file_count: 1, path: "E:/first.lg" };
    fixture.status = "ready";
    fixture.signal = { seq: 0, sectionSeqs: {}, reason: "", updated_sections: [], results: [] };
    fixture.batch_task = create_batch_task();
    fixture.query.mockReset().mockResolvedValue(stats_response(50));
    fixture.toast.mockReset();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const render_session = (children: ReactNode) =>
    act(async () => root.render(<ProjectSessionProvider>{children}</ProjectSessionProvider>));

  it("共用统计查询，合并在途变更、切工程丢弃旧响应、失败保留旧值并支持重试", async () => {
    const requests: Array<
      ReturnType<typeof Promise.withResolvers<ProjectTranslationStatsResponse>>
    > = [];
    fixture.query.mockImplementation(() => {
      const next = Promise.withResolvers<ProjectTranslationStatsResponse>();
      requests.push(next);
      return next.promise;
    });
    const ui = (
      <>
        <StatsConsumer />
        <StatsConsumer />
      </>
    );
    const values = () => [...container.querySelectorAll("output")].map((n) => n.textContent ?? "");

    await render_session(ui);
    expect(fixture.query).toHaveBeenCalledTimes(1);
    await act(async () => requests[0]!.resolve(stats_response(80)));
    expect(values()).toEqual(["80", "80"]);

    // 非 items 变更不触发；多次 items 变更合并补读一次。
    fixture.signal = {
      seq: 1,
      sectionSeqs: { quality: 1 },
      reason: "test",
      updated_sections: ["quality"],
      results: [],
    };
    await render_session(ui);
    expect(fixture.query).toHaveBeenCalledTimes(1);

    for (const seq of [2, 3]) {
      fixture.signal = {
        seq,
        sectionSeqs: { items: seq },
        reason: "test",
        updated_sections: ["items"],
        results: [],
      };
      await render_session(ui);
    }
    expect(fixture.query).toHaveBeenCalledTimes(2);
    await act(async () => requests[1]!.resolve(stats_response(85)));
    expect(fixture.query).toHaveBeenCalledTimes(3);
    await act(async () => requests[2]!.reject(new Error("offline")));
    expect(values()).toEqual(["80", "80"]);
    expect(fixture.toast).toHaveBeenCalledOnce();
    const retry = fixture.toast.mock.calls[0]![2] as { action: { onClick: () => void } };

    // 切工程丢弃迟到响应，且旧工程重试按钮在切出后失效。
    await act(async () => retry.action.onClick());
    expect(fixture.query).toHaveBeenCalledTimes(4);
    fixture.project = { loaded: true, file_count: 1, path: "E:/second.lg" };
    await render_session(ui);
    expect(values()).toEqual(["pending", "pending"]);
    await act(async () => requests[3]!.resolve(stats_response(100, "E:/first.lg")));
    expect(values()).toEqual(["pending", "pending"]);
    await act(async () => requests[4]!.resolve(stats_response(20)));
    expect(values()).toEqual(["20", "20"]);

    fixture.project = { loaded: false, file_count: 0, path: "" };
    await render_session(ui);
    const calls_before_retry = fixture.query.mock.calls.length;
    await act(async () => retry.action.onClick());
    expect(fixture.query).toHaveBeenCalledTimes(calls_before_retry);
  });

  it("多入口共享唯一导出确认弹窗", async () => {
    fixture.query.mockImplementation(async (url: string) =>
      url === "/api/project/translation-stats"
        ? stats_response(100)
        : {
            projectPath: "E:/first.lg",
            snapshot: { entries: [{ file_type: "TXT" }] },
            sectionRevisions: { files: 0 },
            warningCount: 0,
          },
    );
    await render_session(
      <>
        <ExportEntry />
        <ExportEntry />
      </>,
    );
    await act(async () => {
      for (const btn of container.querySelectorAll("button")) btn.click();
    });
    expect(container.querySelectorAll('[data-testid="export-dialog"]')).toHaveLength(1);
  });

  it("挂载批量任务详情面板与清空译文倒计时保护确认框", async () => {
    vi.useFakeTimers();
    const task = fixture.batch_task!;
    task.task_detail_sheet_open = true;
    task.metrics = { ...task.metrics, kind: "request" };
    task.summary = { ...task.summary, status_text: "正在处理批量任务", tone: "success" };
    task.task_confirm_state = { kind: "reset-all", submitting: false };

    await render_session(<div>Agent</div>);
    const stop = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("batch_translation.action.stop"),
    );
    await act(async () => stop?.click());
    expect(task.request_task_action_confirmation).toHaveBeenCalledWith("stop");

    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-primary-action"]',
    )!;
    await act(async () => confirm.click());
    expect(task.confirm_task_action).not.toHaveBeenCalled();
    await act(async () =>
      vi.advanceTimersByTime(Number.parseInt(confirm.textContent!, 10) * 1_000),
    );
    await act(async () => confirm.click());
    expect(task.confirm_task_action).toHaveBeenCalledOnce();
  });
});
