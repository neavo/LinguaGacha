import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilesPage } from "./page";

const state = vi.hoisted(() => ({
  workbench: {
    entries: [] as { file_path?: string; file_type: string; progress: { total_items: number } }[],
    cache_status: "ready",
    apply_table_selection: vi.fn(),
    readonly: false,
    settled_project_path: "project.lg",
    godot_pack_order: { dialog_props: {} },
    game_backup_confirm: { dialog_props: {} },
  },
  task: {
    translation_action_blocked: false,
    request_start_translation: vi.fn(async () => {}),
  },
  navigate_to_agent: vi.fn(),
  lookup: null as { file_path: string } | null,
  clear_lookup: vi.fn(),
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({
    navigate_to_agent: state.navigate_to_agent,
    files_lookup_intent: state.lookup,
    clear_files_lookup_intent: state.clear_lookup,
  }),
}));
vi.mock("@frontend/app/session/batch-task/batch-task-session-context", () => ({
  useBatchTaskSession: () => state.task,
}));
vi.mock("@frontend/app/session/translation-export/translation-export-context", () => ({
  useTranslationExport: () => ({}),
}));
vi.mock("@frontend/app/session/project-translation-stats-context", () => ({
  useProjectTranslationStats: () => ({ total_items: 0 }),
}));
vi.mock("./use-workbench-page-state", () => ({ useWorkbenchPageState: () => state.workbench }));
vi.mock("./components/workbench-command-bar", () => ({
  WorkbenchCommandBar: (props: {
    can_start_translation: boolean;
    on_request_start_translation: () => void;
  }) => (
    <button
      name="start"
      disabled={!props.can_start_translation}
      onClick={props.on_request_start_translation}
    >
      start
    </button>
  ),
}));
vi.mock("./components/workbench-file-table", () => ({
  WorkbenchFileTable: ({ scroll_to_row }: { scroll_to_row?: { row_id: string } }) => (
    <output>{scroll_to_row?.row_id}</output>
  ),
}));
vi.mock("./components/workbench-stats-section", () => ({ WorkbenchStatsSection: () => null }));
vi.mock("./components/workbench-dialogs", () => ({ WorkbenchDialogs: () => null }));
vi.mock("@frontend/features/godot-pack-order/godot-pack-order-dialog", () => ({
  GodotPackOrderDialog: () => null,
}));
vi.mock("@frontend/widgets/file-drop-zone/file-drop-zone", () => ({
  FileDropZone: (props: { children: ReactNode }) => props.children,
}));

describe("FilesPage", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    state.workbench.entries = [{ file_type: "TXT", progress: { total_items: 1 } }];
    state.workbench.cache_status = "ready";
    state.workbench.readonly = false;
    state.workbench.settled_project_path = "project.lg";
    state.task.translation_action_blocked = false;
    state.lookup = null;
    state.clear_lookup.mockImplementation(() => {
      state.lookup = null;
    });
    vi.clearAllMocks();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(): Promise<void> {
    await act(async () => root.render(<FilesPage />));
  }

  async function click(label: string): Promise<void> {
    const btn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) =>
      el.textContent?.includes(label),
    );
    expect(btn).toBeDefined();
    await act(async () => btn!.click());
  }

  it("文件定位意图等待快照就绪后提交选区滚动，翻译入口按文件类型区分直译与转交 Agent", async () => {
    // 1. 定位意图等待快照就绪
    state.lookup = { file_path: "data/a.json" };
    state.workbench.cache_status = "refreshing";
    await render();
    expect(state.clear_lookup).not.toHaveBeenCalled();

    state.workbench.entries = [
      { file_path: "data/a.json", file_type: "TXT", progress: { total_items: 1 } },
    ];
    state.workbench.cache_status = "ready";
    await render();
    expect(state.clear_lookup).toHaveBeenCalledOnce();
    expect(state.workbench.apply_table_selection).toHaveBeenCalledExactlyOnceWith({
      selected_row_ids: ["data/a.json"],
      active_row_id: "data/a.json",
      anchor_row_id: "data/a.json",
    });
    expect(container.querySelector("output")?.textContent).toBe("data/a.json");

    // 2. 纯文本/RPGMaker 可取消或直接翻译
    await click("start");
    await click("app.action.cancel");
    expect(state.task.request_start_translation).not.toHaveBeenCalled();
    await click("start");
    await click("translate_directly");
    expect(state.task.request_start_translation).toHaveBeenCalledOnce();

    // 3. 含 GENERIC/IMAGE（含混合工程）禁止直接翻译，只能转交 Agent
    state.workbench.entries = [
      { file_type: "IMAGE", progress: { total_items: 0 } },
      { file_type: "TXT", progress: { total_items: 5 } },
    ];
    await render();
    await click("start");
    expect(document.body.textContent).not.toContain("translate_directly");
    await click("app.action.handle_with_agent");
    expect(state.navigate_to_agent).toHaveBeenCalledExactlyOnceWith({
      text: 'agent_page.empty.suggestions.translate_full_text @skill("translation")',
    });
  });

  it("不可启动状态下禁用翻译入口，刷新或切换工程自动关闭已打开的选择弹窗", async () => {
    const is_disabled = () =>
      container.querySelector<HTMLButtonElement>('button[name="start"]')!.disabled;

    for (const cache_status of ["idle", "refreshing", "error"]) {
      state.workbench.cache_status = cache_status;
      await render();
      expect(is_disabled()).toBe(true);
      // 首次加载期间保持表格骨架常驻，仅 error 态切换为错误恢复视图。
      expect(container.querySelector("output") !== null).toBe(cache_status !== "error");
    }
    state.workbench.cache_status = "ready";
    state.workbench.entries = [];
    await render();
    expect(is_disabled()).toBe(true);

    state.workbench.entries = [{ file_type: "TXT", progress: { total_items: 1 } }];
    state.workbench.readonly = true;
    await render();
    expect(is_disabled()).toBe(true);

    state.workbench.readonly = false;
    state.task.translation_action_blocked = true;
    await render();
    expect(is_disabled()).toBe(true);

    state.task.translation_action_blocked = false;
    await render();
    await click("start");
    state.workbench.cache_status = "refreshing";
    await render();
    state.workbench.cache_status = "ready";
    await render();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    await click("start");
    state.workbench.settled_project_path = "other.lg";
    await render();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});
