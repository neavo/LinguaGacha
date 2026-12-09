const { lifecycle, push_toast } = vi.hoisted(() => ({
  lifecycle: { can_close: true, request_close: vi.fn() },
  push_toast: vi.fn(),
}));
vi.mock("@frontend/app/session/project-lifecycle/project-lifecycle-context", () => ({
  useProjectLifecycle: () => lifecycle,
}));
import { act, createElement, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api_fetch, DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { read_json_string } from "@domain/json";
import type { ProjectItemPublicRecord } from "@domain/item";
import type { ProjectChangeSignal } from "@frontend/app/state/project-change-signal";
import { useWorkbenchPageState } from "@frontend/pages/files-page/use-workbench-page-state";
import type { DesktopPathPickResult } from "@gui/bridge-types";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

type ApiResponder = Record<string, unknown> | ((body: Record<string, unknown>) => unknown);

const api_queues = new Map<string, ApiResponder[]>();
const pick_source_paths = vi.fn<() => Promise<DesktopPathPickResult>>();

let project_files: Record<string, { file_path: string; file_type: string; sort_index: number }> =
  {};
let project_items: ReadonlyMap<number, ProjectItemPublicRecord> = new Map();
let change_signal: ProjectChangeSignal;

const runtime_fixture = {
  commit_project_write: vi.fn(async ({ run }: { run: () => Promise<unknown> }) => ({
    payload: await run(),
    write_result: { accepted: true, changes: [] },
  })),
  project_snapshot: { loaded: true, path: "E:/demo/sample.lg" },
  project_store: {
    getState: () => ({
      files: project_files,
      items: project_items,
      revisions: { projectRevision: 1, sections: { files: 1, items: 2 } },
    }),
  },
  get project_change_signal() {
    return change_signal;
  },
  settings_snapshot: {},
  refresh_project_snapshot: vi.fn(),
  runtime_snapshot: { revision: 0, owner: null as "batch_translation" | "agent" | null },
};

Object.defineProperty(window, "desktopApp", {
  value: create_desktop_bridge_api_mock({ methods: { pickSourceFilePaths: pick_source_paths } }),
  configurable: true,
});

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => runtime_fixture,
  useProjectChangeSignal: () => change_signal,
  useRuntimeSnapshot: () => runtime_fixture.runtime_snapshot,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  dismiss_toast: vi.fn(),
  push_error_toast: push_toast,
  push_toast,
  run_modal_progress_toast: vi.fn(
    async (opts: { task: () => Promise<unknown> }) => await opts.task(),
  ),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (load) => ({
  ...(await load<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: vi.fn(),
  report_renderer_error: vi.fn(async () => undefined),
}));

function make_signal(
  seq: number,
  updated_sections: ProjectChangeSignal["updated_sections"] = [],
): ProjectChangeSignal {
  return {
    seq,
    sectionSeqs: Object.fromEntries(updated_sections.map((s) => [s, seq])),
    reason: "project_read_sections",
    updated_sections,
    results: [],
  };
}

function enqueue_api(path: string, responder: ApiResponder): void {
  const queue = api_queues.get(path) ?? [];
  queue.push(responder);
  api_queues.set(path, queue);
}

describe("useWorkbenchPageState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest_state: ReturnType<typeof useWorkbenchPageState> | null = null;

  beforeEach(() => {
    api_queues.clear();
    project_files = { "old.txt": { file_path: "old.txt", file_type: "TXT", sort_index: 0 } };
    project_items = new Map();
    change_signal = make_signal(0);
    push_toast.mockReset();
    pick_source_paths.mockReset();
    vi.mocked(api_fetch)
      .mockReset()
      .mockImplementation(async (path: string, body = {}) => {
        const responder = api_queues.get(path)?.shift();
        if (responder !== undefined) {
          return typeof responder === "function" ? await responder(body) : responder;
        }
        if (path === "/api/workbench/snapshot") {
          const items = [...project_items.values()];
          const entries = Object.values(project_files).map((f) => {
            const total = items.filter((i) => i.file_path === f.file_path).length;
            return {
              file_path: read_json_string(f.file_path),
              file_type: read_json_string(f.file_type, "TXT"),
              sort_index: f.sort_index,
              progress: {
                total_items: total,
                completed_count: 0,
                skipped_count: 0,
                pending_count: total,
                completion_percent: 0,
              },
            };
          });
          return {
            projectPath: runtime_fixture.project_snapshot.path,
            sectionRevisions: { files: 1, items: 2 },
            snapshot: { entries },
          };
        }
        if (path === "/api/workbench/files/preview") return { files: [] };
        return { accepted: true, changes: [] };
      });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    latest_state = null;
  });

  function Probe(): JSX.Element | null {
    latest_state = useWorkbenchPageState();
    return null;
  }

  async function render_hook(): Promise<void> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => root?.render(createElement(Probe)));
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("首次挂载忽略无关变更信号完成全量刷新，全选文件可请求批量删除", async () => {
    project_files = {
      "chapter01.txt": { file_path: "chapter01.txt", file_type: "TXT", sort_index: 1 },
      "chapter02.txt": { file_path: "chapter02.txt", file_type: "TXT", sort_index: 2 },
    };
    change_signal = make_signal(1, ["quality"]);
    await render_hook();

    expect(latest_state).toMatchObject({
      cache_status: "ready",
      settled_project_path: "E:/demo/sample.lg",
    });
    expect(latest_state?.entries.map((e) => e.file_path)).toEqual([
      "chapter01.txt",
      "chapter02.txt",
    ]);

    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["chapter01.txt", "chapter02.txt"],
        active_row_id: "chapter02.txt",
        anchor_row_id: "chapter01.txt",
      });
    });
    expect(latest_state?.can_delete_selected_files).toBe(true);
    act(() => latest_state?.request_delete_selected_files());
    expect(latest_state?.dialog_state).toMatchObject({
      kind: "delete-file",
      file_paths: ["chapter01.txt", "chapter02.txt"],
    });
  });

  it("文件重置与改名失败或冲突时保留弹窗可供重试，成功后关闭", async () => {
    enqueue_api("/api/workbench/file/reset", () => {
      throw new Error("failed");
    });
    enqueue_api("/api/workbench/file/reset", { accepted: true, changes: [] });
    enqueue_api("/api/workbench/file/rename", () => {
      throw new DesktopApiError({
        code: "request.validation_failed",
        details: { conflicts: [{ conflict: "other.txt", files: ["old.txt", "other.txt"] }] },
      });
    });
    enqueue_api("/api/workbench/file/rename", { accepted: true, changes: [] });
    await render_hook();

    // 重置失败保留弹窗，重试成功关闭
    act(() => latest_state?.request_reset_file("old.txt"));
    await act(async () => latest_state?.confirm_dialog());
    expect(latest_state?.dialog_state).toMatchObject({ kind: "reset-file", submitting: false });
    await act(async () => latest_state?.confirm_dialog());
    expect(api_fetch).toHaveBeenCalledWith("/api/workbench/file/reset", {
      file_paths: ["old.txt"],
      expected_section_revisions: { files: 1, items: 2 },
    });
    expect(latest_state?.dialog_state.kind).toBeNull();

    // 改名冲突警告并保留弹窗，改用新名成功关闭
    push_toast.mockClear();
    act(() => latest_state?.request_rename_file("old.txt"));
    await act(async () => latest_state?.confirm_rename_file("other.txt"));
    expect(latest_state?.dialog_state).toMatchObject({ kind: "rename-file", submitting: false });
    expect(push_toast).toHaveBeenCalledExactlyOnceWith("warning", expect.any(String));
    await act(async () => latest_state?.confirm_rename_file("new.txt"));
    expect(api_fetch).toHaveBeenCalledWith("/api/workbench/file/rename", {
      file_path: "old.txt",
      new_file_path: "new.txt",
      expected_section_revisions: { files: 1, items: 2 },
    });
    expect(latest_state?.dialog_state.kind).toBeNull();
  });

  it("文件选择器添加文件经预览进入继承确认，选择不继承直接提交导入", async () => {
    pick_source_paths.mockResolvedValue({ canceled: false, paths: ["E:/demo/new.txt"] });
    enqueue_api("/api/workbench/files/preview", {
      files_revision: 1,
      files: [{ source_path: "E:/demo/new.txt", file_path: "new.txt", conflict: false }],
    });
    enqueue_api("/api/workbench/files/import", { accepted: true, changes: [] });
    await render_hook();

    await act(async () => latest_state?.request_add_file());
    expect(latest_state?.dialog_state.kind).toBe("inherit-import-files");
    await act(async () => latest_state?.secondary_dialog());
    expect(api_fetch).toHaveBeenCalledWith(
      "/api/workbench/files/import",
      expect.objectContaining({
        files: [expect.objectContaining({ source_path: "E:/demo/new.txt", file_path: "new.txt" })],
        conflict_action: "skip",
        inheritance_mode: "none",
        expected_section_revisions: { files: 1, items: 2 },
      }),
    );
  });
});
