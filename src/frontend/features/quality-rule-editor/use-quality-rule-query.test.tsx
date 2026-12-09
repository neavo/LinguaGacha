import { createProjectChangeSignalStore } from "@frontend/app/state/project-change-signal-store";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useQualityRuleQuery } from "./use-quality-rule-query";

const read_mock = vi.hoisted(() => vi.fn());
vi.mock("@frontend/features/quality-rule-editor/quality-rule-api-client", async (import_actual) => {
  const actual =
    await import_actual<
      typeof import("@frontend/features/quality-rule-editor/quality-rule-api-client")
    >();
  return {
    ...actual,
    createQualityRuleApi: (request: Parameters<typeof actual.createQualityRuleApi>[0]) => ({
      ...actual.createQualityRuleApi(request),
      read_quality_rule_snapshot: read_mock,
    }),
  };
});

let active_project: { path: string; pageSnapshots: Map<string, unknown> } | undefined;
let changes = createProjectChangeSignalStore();
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({ active_project }),
  useProjectChangeSignal: () => changes.getSnapshot(),
}));

const DEFAULT_SLICE = { enabled: true, section_revision: 0 };
const on_load_error = vi.fn();
const normalize_slice = (slice: { enabled?: unknown } | undefined, section_revision: number) => ({
  enabled: slice?.enabled === undefined ? true : Boolean(slice.enabled),
  section_revision,
});

describe("useQualityRuleQuery", () => {
  let root: Root;
  let state!: ReturnType<typeof useQualityRuleQuery<"glossary", typeof DEFAULT_SLICE>>;

  function Probe(props: { project_path: string }) {
    if (active_project?.path !== props.project_path)
      active_project = { path: props.project_path, pageSnapshots: new Map() };
    state = useQualityRuleQuery({
      rule_type: "glossary",
      project_path: props.project_path,
      session_ready: true,
      default_slice: DEFAULT_SLICE,
      normalize_slice,
      on_load_error,
    });
    return null;
  }

  beforeEach(() => {
    read_mock.mockReset();
    on_load_error.mockReset();
    active_project = undefined;
    changes = createProjectChangeSignalStore();
    root = createRoot(document.createElement("div"));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  it("按 quality 分区变更刷新，同序号回切复用缓存，分区变化后保留旧内容后台刷新", async () => {
    const response = {
      projectPath: "demo.lg",
      sectionRevisions: { quality: 3 },
      qualityRule: { enabled: true },
    };
    read_mock.mockResolvedValue(response);

    await act(async () => root.render(<Probe project_path="" />));
    expect(read_mock).not.toHaveBeenCalled();

    await act(async () => root.render(<Probe project_path="demo.lg" />));
    expect(state).toMatchObject({
      quality_status: "ready",
      quality_slice: { enabled: true, section_revision: 3 },
    });

    // 非 quality 分区变更或同序号重挂载均不重复查询。
    changes.applySnapshot({ seq: 1, updated_sections: ["items"], reason: "test", results: [] });
    await act(async () => root.render(null));
    await act(async () => root.render(<Probe project_path="demo.lg" />));
    expect(read_mock).toHaveBeenCalledOnce();

    // quality 变更后回切：先展示缓存并后台刷新。
    await act(async () => root.render(null));
    changes.applySnapshot({ seq: 2, updated_sections: ["quality"], reason: "test", results: [] });
    const pending = Promise.withResolvers<typeof response>();
    read_mock.mockReturnValueOnce(pending.promise);
    await act(async () => root.render(<Probe project_path="demo.lg" />));
    expect(state.quality_status).toBe("ready");
    expect(read_mock).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve({ ...response, qualityRule: { enabled: false } }));
    expect(state.quality_slice.enabled).toBe(false);
  });

  it("首次失败进入 error，已有快照刷新失败保留内容并通知错误", async () => {
    const error = new Error("load failed");
    read_mock.mockRejectedValueOnce(error);
    await act(async () => root.render(<Probe project_path="demo.lg" />));
    expect(state.quality_status).toBe("error");
    expect(on_load_error).toHaveBeenCalledExactlyOnceWith(error);

    read_mock.mockResolvedValueOnce({
      projectPath: "demo.lg",
      sectionRevisions: { quality: 7 },
      qualityRule: { enabled: false },
    });
    await act(async () => state.reload_quality_rule_snapshot());
    expect(state).toMatchObject({
      quality_status: "ready",
      quality_slice: { enabled: false, section_revision: 7 },
    });

    on_load_error.mockClear();
    read_mock.mockRejectedValueOnce(error);
    await act(async () => state.reload_quality_rule_snapshot());
    expect(state).toMatchObject({
      quality_status: "ready",
      quality_slice: { enabled: false, section_revision: 7 },
    });
    expect(on_load_error).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("切工程后丢弃旧工程的迟到加载与显式刷新响应", async () => {
    const old_load = Promise.withResolvers<unknown>();
    const new_load = Promise.withResolvers<unknown>();
    read_mock.mockReturnValueOnce(old_load.promise).mockReturnValueOnce(new_load.promise);

    await act(async () => root.render(<Probe project_path="old.lg" />));
    await act(async () => root.render(<Probe project_path="new.lg" />));
    await act(async () =>
      old_load.resolve({
        projectPath: "old.lg",
        sectionRevisions: { quality: 1 },
        qualityRule: { enabled: true },
      }),
    );
    expect(state.quality_status).toBe("loading");

    await act(async () =>
      new_load.resolve({
        projectPath: "new.lg",
        sectionRevisions: { quality: 4 },
        qualityRule: { enabled: false },
      }),
    );
    expect(state).toMatchObject({
      quality_status: "ready",
      quality_slice: { enabled: false, section_revision: 4 },
    });

    // 显式刷新迟到同样不覆盖已切到的新工程。
    const late_refresh = Promise.withResolvers<unknown>();
    read_mock.mockReturnValueOnce(late_refresh.promise).mockResolvedValueOnce({
      projectPath: "third.lg",
      sectionRevisions: { quality: 9 },
      qualityRule: { enabled: true },
    });
    let refresh!: Promise<unknown>;
    await act(async () => {
      refresh = state.refresh_quality_rule_snapshot();
      await Promise.resolve();
    });
    await act(async () => root.render(<Probe project_path="third.lg" />));
    await act(async () => {
      late_refresh.resolve({
        projectPath: "new.lg",
        sectionRevisions: { quality: 5 },
        qualityRule: { enabled: false },
      });
      await refresh;
    });
    expect(state.quality_slice).toEqual({ enabled: true, section_revision: 9 });
  });
});
