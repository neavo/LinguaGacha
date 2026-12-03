import { createProjectChangeSignalStore } from "@frontend/app/state/project-change-signal-store";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { read_quality_rule_snapshot_mock } = vi.hoisted(() => ({
  read_quality_rule_snapshot_mock: vi.fn(),
}));

vi.mock("@frontend/features/quality-rule-editor/quality-rule-api-client", async (import_actual) => {
  const actual =
    await import_actual<
      typeof import("@frontend/features/quality-rule-editor/quality-rule-api-client")
    >();
  return {
    ...actual,
    createQualityRuleApi: (request: Parameters<typeof actual.createQualityRuleApi>[0]) => ({
      ...actual.createQualityRuleApi(request),
      read_quality_rule_snapshot: read_quality_rule_snapshot_mock,
    }),
  };
});

let active_project: { path: string; pageSnapshots: Map<string, unknown> } | undefined;
let changes = createProjectChangeSignalStore();

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({ active_project }),
  useProjectChangeSignal: () => changes.getSnapshot(),
}));

import { useQualityRuleQuery } from "./use-quality-rule-query";

const DEFAULT_SLICE = { enabled: true, section_revision: 0 };
const on_load_error = vi.fn();
const normalize_slice = (slice: { enabled?: unknown } | undefined, section_revision: number) => ({
  enabled: slice?.enabled === undefined ? true : Boolean(slice.enabled),
  section_revision,
});

let current_state: ReturnType<typeof useQualityRuleQuery<"glossary", typeof DEFAULT_SLICE>> | null =
  null;

function QueryProbe(props: { project_path: string; session_ready?: boolean }) {
  if (active_project?.path !== props.project_path)
    active_project = { path: props.project_path, pageSnapshots: new Map() };
  current_state = useQualityRuleQuery({
    rule_type: "glossary",
    project_path: props.project_path,
    session_ready: props.session_ready ?? true,
    default_slice: DEFAULT_SLICE,
    normalize_slice,
    on_load_error,
  });
  return null;
}

describe("quality rule query lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    read_quality_rule_snapshot_mock.mockReset();
    on_load_error.mockReset();
    current_state = null;
    active_project = undefined;
    changes = createProjectChangeSignalStore();
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  it("只在会话可读且 quality 事实变化时刷新规则切片", async () => {
    read_quality_rule_snapshot_mock.mockResolvedValue({
      projectPath: "E:/demo/demo.lg",
      sectionRevisions: { quality: 3 },
      qualityRule: { enabled: false },
    });

    await act(async () => root.render(<QueryProbe project_path="" />));
    expect(read_quality_rule_snapshot_mock).not.toHaveBeenCalled();
    expect(current_state).toMatchObject({
      quality_slice: DEFAULT_SLICE,
      quality_status: "idle",
    });

    await act(async () => root.render(<QueryProbe project_path="E:/demo/demo.lg" />));
    expect(read_quality_rule_snapshot_mock).toHaveBeenCalledTimes(1);
    expect(current_state).toMatchObject({
      quality_slice: { enabled: false, section_revision: 3 },
      quality_status: "ready",
    });

    changes.applySnapshot({ seq: 1, updated_sections: ["items"], reason: "test", results: [] });
    await act(async () => root.render(<QueryProbe project_path="E:/demo/demo.lg" />));
    expect(read_quality_rule_snapshot_mock).toHaveBeenCalledTimes(1);

    changes.applySnapshot({ seq: 2, updated_sections: ["quality"], reason: "test", results: [] });
    await act(async () => root.render(<QueryProbe project_path="E:/demo/demo.lg" />));
    expect(read_quality_rule_snapshot_mock).toHaveBeenCalledTimes(2);
  });

  it("带相同分区序号回切时复用规则，分区变化后保留内容并后台刷新", async () => {
    const response = {
      projectPath: "demo.lg",
      sectionRevisions: { quality: 1 },
      qualityRule: { enabled: true },
    };
    read_quality_rule_snapshot_mock.mockResolvedValue(response);
    const render = () => act(async () => root.render(<QueryProbe project_path="demo.lg" />));
    await render();
    await act(async () => root.render(null));
    await render();
    expect(read_quality_rule_snapshot_mock).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    changes.applySnapshot({ seq: 2, updated_sections: ["quality"], reason: "test", results: [] });
    changes.applySnapshot({ seq: 3, updated_sections: ["items"], reason: "test", results: [] });
    const pending = Promise.withResolvers<typeof response>();
    read_quality_rule_snapshot_mock.mockReturnValueOnce(pending.promise);
    await render();
    expect(current_state?.quality_status).toBe("ready");
    expect(read_quality_rule_snapshot_mock).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve({ ...response, qualityRule: { enabled: false } }));
    expect(current_state?.quality_slice.enabled).toBe(false);
  });

  it("首次失败通知，已有快照刷新失败时保留内容", async () => {
    const error = new Error("load failed");
    read_quality_rule_snapshot_mock.mockRejectedValue(error);
    await act(async () => root.render(<QueryProbe project_path="E:/demo/demo.lg" />));
    expect(current_state?.quality_status).toBe("error");
    expect(on_load_error).toHaveBeenCalledExactlyOnceWith(error);
    on_load_error.mockClear();

    read_quality_rule_snapshot_mock.mockResolvedValue({
      projectPath: "E:/demo/demo.lg",
      sectionRevisions: { quality: 7 },
      qualityRule: { enabled: false },
    });
    await act(async () => current_state?.reload_quality_rule_snapshot());
    expect(current_state).toMatchObject({
      quality_status: "ready",
      quality_slice: { enabled: false, section_revision: 7 },
    });

    read_quality_rule_snapshot_mock.mockRejectedValue(error);
    await act(async () => current_state?.reload_quality_rule_snapshot());
    expect(current_state).toMatchObject({
      quality_status: "ready",
      quality_slice: { enabled: false, section_revision: 7 },
    });
    expect(on_load_error).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("项目切换后不接纳旧项目的迟到响应", async () => {
    let resolve_old!: (value: unknown) => void;
    let resolve_new!: (value: unknown) => void;
    read_quality_rule_snapshot_mock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolve_old = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolve_new = resolve;
          }),
      );

    await act(async () => root.render(<QueryProbe project_path="E:/old/old.lg" />));
    await vi.waitFor(() => expect(read_quality_rule_snapshot_mock).toHaveBeenCalledTimes(1));
    await act(async () => root.render(<QueryProbe project_path="E:/new/new.lg" />));
    expect(current_state).toMatchObject({
      quality_slice: DEFAULT_SLICE,
      quality_status: "loading",
    });

    await act(async () =>
      resolve_old({
        projectPath: "E:/old/old.lg",
        sectionRevisions: { quality: 1 },
        qualityRule: { enabled: true },
      }),
    );
    expect(current_state).toMatchObject({
      quality_slice: DEFAULT_SLICE,
      quality_status: "loading",
    });

    await act(async () =>
      resolve_new({
        projectPath: "E:/new/new.lg",
        sectionRevisions: { quality: 4 },
        qualityRule: { enabled: false },
      }),
    );
    expect(current_state).toMatchObject({
      quality_slice: { enabled: false, section_revision: 4 },
      quality_status: "ready",
    });
  });

  it("显式刷新迟到时不覆盖新工程切片", async () => {
    read_quality_rule_snapshot_mock.mockResolvedValueOnce({
      projectPath: "E:/old/old.lg",
      sectionRevisions: { quality: 1 },
      qualityRule: { enabled: true },
    });
    await act(async () => root.render(<QueryProbe project_path="E:/old/old.lg" />));
    await vi.waitFor(() => expect(current_state?.quality_status).toBe("ready"));

    let resolve_refresh!: (value: unknown) => void;
    read_quality_rule_snapshot_mock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolve_refresh = resolve;
        }),
    );
    let refresh!: Promise<unknown>;
    await act(async () => {
      refresh = current_state!.refresh_quality_rule_snapshot();
      await Promise.resolve();
    });

    read_quality_rule_snapshot_mock.mockResolvedValueOnce({
      projectPath: "E:/new/new.lg",
      sectionRevisions: { quality: 4 },
      qualityRule: { enabled: false },
    });
    await act(async () => root.render(<QueryProbe project_path="E:/new/new.lg" />));
    await vi.waitFor(() => expect(current_state?.quality_slice.section_revision).toBe(4));

    await act(async () => {
      resolve_refresh({
        projectPath: "E:/old/old.lg",
        sectionRevisions: { quality: 2 },
        qualityRule: { enabled: true },
      });
      await refresh;
    });
    expect(current_state).toMatchObject({
      quality_slice: { enabled: false, section_revision: 4 },
      quality_status: "ready",
    });
  });
});
