import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { find_agent_reference_ranges } from "@shared/agent-reference";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { useTranslationExportFlow } from "./use-translation-export-flow";

const mocks = vi.hoisted(() => ({
  api_fetch: vi.fn(),
  workbench: vi.fn(),
  warnings: vi.fn(),
  push_toast: vi.fn(),
  navigate_to_agent: vi.fn(),
  project_snapshot: { loaded: true, file_count: 1, path: "E:/demo/sample.lg" },
  settings_snapshot: { translation_save_mode: "PROJECT", translation_fixed_path: "" },
}));

vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: (path: string, request: unknown) =>
    path === "/api/workbench/snapshot"
      ? mocks.workbench(request)
      : path === "/api/proofreading/query"
        ? mocks.warnings(request)
        : mocks.api_fetch(path, request),
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: mocks.push_toast }));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({ navigate_to_agent: mocks.navigate_to_agent }),
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    project_snapshot: mocks.project_snapshot,
    settings_snapshot: mocks.settings_snapshot,
  }),
}));

describe("useTranslationExportFlow", () => {
  let root: Root;
  let flow!: ReturnType<typeof useTranslationExportFlow>;

  function Probe() {
    flow = useTranslationExportFlow();
    return null;
  }

  beforeEach(() => {
    vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock());
    mocks.api_fetch.mockReset().mockResolvedValue({ accepted: true });
    mocks.warnings.mockReset().mockResolvedValue({
      projectPath: "E:/demo/sample.lg",
      sectionRevisions: { files: 7 },
      warningCount: 0,
    });
    mocks.workbench.mockReset().mockResolvedValue({
      projectPath: "E:/demo/sample.lg",
      sectionRevisions: { files: 7 },
      snapshot: { entries: [{ file_type: "TXT", file_path: "native.txt" }] },
    });
    mocks.push_toast.mockReset();
    mocks.navigate_to_agent.mockReset();
    mocks.project_snapshot = { loaded: true, file_count: 1, path: "E:/demo/sample.lg" };
    mocks.settings_snapshot = { translation_save_mode: "PROJECT", translation_fixed_path: "" };
    root = createRoot(document.createElement("div"));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  const render_probe = () => act(async () => root.render(<Probe />));
  const flush = () => act(async () => Promise.resolve());

  it("两步确认、仅 Agent 资产禁导与空工程关闭", async () => {
    mocks.settings_snapshot.translation_save_mode = "MANUAL";
    const pick = vi
      .spyOn(window.desktopApp, "pickDirectory")
      .mockResolvedValue({ canceled: false, paths: ["E:/chosen"] });
    mocks.warnings.mockResolvedValue({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 7 },
      warningCount: 3,
    });
    mocks.workbench.mockResolvedValue({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 7 },
      snapshot: {
        entries: [
          { file_type: "TXT", file_path: "native.txt" },
          { file_type: "MEDIA", file_path: "movie.media" },
        ],
      },
    });

    await render_probe();
    act(() => flow.request_export());
    await flush();
    expect(flow.state).toMatchObject({ phase: "ready", step: "warnings", warning_count: 3 });

    // 有格式限制时不可在 warnings 阶段直接导出。
    await act(async () => flow.confirm_export());
    expect(mocks.api_fetch).not.toHaveBeenCalled();

    act(() => {
      flow.next_step();
      flow.next_step();
    });
    expect(flow.state).toMatchObject({ phase: "ready", step: "files", has_agent_files: true });
    await act(async () => flow.confirm_export());
    expect(pick).toHaveBeenCalledOnce();
    expect(mocks.api_fetch).toHaveBeenCalledExactlyOnceWith("/api/translation/files/generate", {
      project_path: mocks.project_snapshot.path,
      expected_section_revisions: { files: 7 },
      output_directory: "E:/chosen",
    });

    // 仅 Agent 资产拒绝直接导出；空工程禁用入口并自动关闭。
    mocks.api_fetch.mockClear();
    mocks.warnings.mockResolvedValue({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 7 },
      warningCount: 0,
    });
    mocks.workbench.mockResolvedValueOnce({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 7 },
      snapshot: { entries: [{ file_type: "IMAGE", file_path: "book.image" }] },
    });
    act(() => flow.request_export());
    await flush();
    await act(async () => flow.confirm_export());
    expect(mocks.api_fetch).not.toHaveBeenCalled();
    mocks.project_snapshot.file_count = 0;
    await render_probe();
    expect(flow.can_request_export).toBe(false);
    expect(flow.state.phase).toBe("closed");
  });

  it("转交 Agent 按阶段预填审校步骤，PROJECT 模式提交期间防重入", async () => {
    mocks.warnings.mockResolvedValue({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 7 },
      warningCount: 2,
    });
    mocks.workbench.mockResolvedValue({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 7 },
      snapshot: {
        entries: [
          { file_type: "IMAGE", file_path: "book.image" },
          { file_type: "TXT", file_path: "native.txt" },
        ],
      },
    });
    await render_probe();

    for (const step of ["warnings", "files"] as const) {
      mocks.navigate_to_agent.mockClear();
      act(() => flow.request_export());
      await flush();
      if (step === "files") act(() => flow.next_step());
      act(() => flow.jump_to_agent());
      const text = mocks.navigate_to_agent.mock.calls[0]![0].text;
      expect(
        find_agent_reference_ranges(text).some(
          ({ reference }) => reference.kind === "skill" && reference.name === "project-operation",
        ),
      ).toBe(true);
      expect(text.includes("app.agent_input.steps.review")).toBe(step === "warnings");
    }

    // 提交期间防并发重复导出。
    const pending = Promise.withResolvers<unknown>();
    mocks.api_fetch.mockReturnValueOnce(pending.promise);
    act(() => flow.request_export());
    await flush();
    act(() => flow.next_step());
    let exporting!: Promise<void>;
    await act(async () => {
      exporting = flow.confirm_export();
      void flow.confirm_export();
    });
    expect(mocks.api_fetch).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve({ accepted: true });
      await exporting;
    });
    expect(flow.state.phase).toBe("closed");
  });

  it("预检失败、文件修订不一致、导出错误与修订冲突均安全恢复或重检", async () => {
    mocks.warnings.mockRejectedValueOnce(new Error("warnings unavailable"));
    await render_probe();
    act(() => flow.request_export());
    await flush();
    expect(flow.state.phase).toBe("check-failed");

    // 修订不一致拒绝绕过确认。
    mocks.warnings.mockResolvedValueOnce({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 8 },
      warningCount: 0,
    });
    act(() => flow.retry_check());
    await flush();
    expect(flow.state.phase).toBe("check-failed");
    await act(async () => flow.confirm_export());
    expect(mocks.api_fetch).not.toHaveBeenCalled();

    // 恢复通过后，一般导出错误保留确认并 toast，修订冲突自动重检范围。
    act(() => flow.retry_check());
    await flush();
    mocks.api_fetch
      .mockRejectedValueOnce(new Error("disk failed"))
      .mockRejectedValueOnce(new DesktopApiError({ code: "data.revision_conflict" }));
    await act(async () => flow.confirm_export());
    expect(flow.state.phase).toBe("ready");
    expect(mocks.push_toast).toHaveBeenCalledOnce();

    mocks.warnings.mockResolvedValueOnce({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 8 },
      warningCount: 0,
    });
    mocks.workbench.mockResolvedValueOnce({
      projectPath: mocks.project_snapshot.path,
      sectionRevisions: { files: 8 },
      snapshot: { entries: [{ file_type: "MEDIA", file_path: "new" }] },
    });
    await act(async () => flow.confirm_export());
    expect(flow.state).toMatchObject({
      phase: "ready",
      files_revision: 8,
      has_agent_files: true,
      has_supported_files: false,
    });
  });

  it("关闭、目录取消与工程切换淘汰迟到预检和提交", async () => {
    const pending_query = Promise.withResolvers<unknown>();
    mocks.workbench.mockReturnValueOnce(pending_query.promise);
    await render_probe();
    act(() => flow.request_export());
    act(() => flow.close());
    await act(async () =>
      pending_query.resolve({
        projectPath: "E:/demo/sample.lg",
        sectionRevisions: { files: 7 },
        snapshot: { entries: [{ file_type: "TXT", file_path: "native.txt" }] },
      }),
    );
    expect(flow.state.phase).toBe("closed");

    mocks.settings_snapshot.translation_save_mode = "MANUAL";
    const pick_gate = Promise.withResolvers<{ canceled: boolean; paths: string[] }>();
    vi.spyOn(window.desktopApp, "pickDirectory")
      .mockResolvedValueOnce({ canceled: true, paths: [] })
      .mockReturnValueOnce(pick_gate.promise);

    act(() => flow.request_export());
    await flush();
    await act(async () => flow.confirm_export());
    expect(flow.state.phase).toBe("closed");

    act(() => flow.request_export());
    await flush();
    let exporting!: Promise<void>;
    act(() => {
      exporting = flow.confirm_export();
    });
    mocks.project_snapshot.path = "other.lg";
    await render_probe();
    await act(async () => {
      pick_gate.resolve({ canceled: false, paths: ["E:/chosen"] });
      await exporting;
    });
    expect(mocks.api_fetch).not.toHaveBeenCalled();
    expect(flow.state.phase).toBe("closed");
  });
});
