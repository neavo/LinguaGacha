const lifecycle = vi.hoisted(() => ({ can_close: true, request_close: vi.fn() }));
vi.mock("@frontend/app/session/project-lifecycle/project-lifecycle-context", () => ({
  useProjectLifecycle: () => lifecycle,
}));
import { type JSX, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api_fetch, DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { read_json_string } from "@domain/json";
import type { ProjectItemPublicRecord } from "@domain/item";
import type { ProjectChangeSignal } from "@frontend/app/state/project-change-signal";

import { useWorkbenchPageState } from "@frontend/pages/files-page/use-workbench-page-state";
import type { DesktopPathPickResult } from "@gui/bridge-types";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

type RuntimeFixture = {
  commit_project_write: ReturnType<typeof vi.fn>;
  project_snapshot: {
    loaded: boolean;
    path: string;
  };
  project_store: {
    getState: () => {
      files: Record<string, unknown>;
      items: ReadonlyMap<number, ProjectItemPublicRecord>;

      revisions?: {
        sections?: Record<string, number>;
      };
    };
  };
  project_change_signal: ProjectChangeSignal;
  settings_snapshot: Record<string, unknown>;
  refresh_project_snapshot: ReturnType<typeof vi.fn>;
  runtime_snapshot: { revision: number; owner: "batch_translation" | "agent" | null };
};

type WorkbenchPickerFixture = {
  pickSourceFilePaths: ReturnType<typeof vi.fn<() => Promise<DesktopPathPickResult>>>;
};

type ToastFixture = {
  push_toast: ReturnType<typeof vi.fn>;
  run_modal_progress_toast: ReturnType<typeof vi.fn>;
};

type ApiRouteResponder = Record<string, unknown> | ((body: Record<string, unknown>) => unknown);

/** 为文件列表提供独立条目事实。 */
function create_test_items(
  items: Record<string, ProjectItemPublicRecord> = {},
): ReadonlyMap<number, ProjectItemPublicRecord> {
  return new Map(Object.values(items).map((item) => [item.item_id, item]));
}

// 可变容器让模块级 mock 在不重复注册模块的前提下读取每个用例的运行态。
const runtime_fixture: { current: RuntimeFixture } = {
  current: create_runtime_fixture(),
};

const workbench_picker_fixture: { current: WorkbenchPickerFixture } = {
  current: {
    pickSourceFilePaths: vi.fn<() => Promise<DesktopPathPickResult>>(),
  },
};

const toast_fixture: { current: ToastFixture } = {
  current: create_toast_fixture(),
};

const api_route_queues = new Map<string, ApiRouteResponder[]>();

Object.defineProperty(window, "desktopApp", {
  value: create_desktop_bridge_api_mock({
    methods: workbench_picker_fixture.current,
  }),
  configurable: true,
});

vi.mock("@frontend/app/state/use-desktop-state", () => {
  return {
    useDesktopState: () => runtime_fixture.current,
    useProjectChangeSignal: () => runtime_fixture.current.project_change_signal,
    useRuntimeSnapshot: () => runtime_fixture.current.runtime_snapshot,
  };
});

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  dismiss_toast: vi.fn(),
  get push_error_toast() {
    return toast_fixture.current.push_toast;
  },
  get push_toast() {
    return toast_fixture.current.push_toast;
  },
  get run_modal_progress_toast() {
    return toast_fixture.current.run_modal_progress_toast;
  },
}));

vi.mock("@frontend/app/locale/locale-context", () => {
  return {
    useI18n: () => {
      return {
        t: (key: string) => key,
      };
    },
  };
});

vi.mock("@frontend/app/desktop/desktop-api", async (load) => ({
  ...(await load<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: vi.fn(),
  report_renderer_error: vi.fn(async () => undefined),
}));

/** 模拟后端分区变更信号。 */
function create_project_change_signal(
  seq: number,
  options: {
    reason?: string;
    updatedSections?: ProjectChangeSignal["updated_sections"];
  } = {},
): ProjectChangeSignal {
  const updated_sections = options.updatedSections ?? ["project", "files", "items"];
  return {
    seq,
    sectionSeqs: Object.fromEntries(updated_sections.map((section) => [section, seq])),
    reason: options.reason ?? "project_read_sections",
    updated_sections,
    results: [],
  };
}

/** 隔离共享状态，按测试场景控制运行占用。 */
function create_runtime_fixture(): RuntimeFixture {
  return {
    commit_project_write: vi.fn(async ({ run }: { run: () => Promise<unknown> }) => {
      const payload = await run();
      return {
        payload,
        write_result: {
          accepted: true,
          changes: [],
        },
      };
    }),
    project_snapshot: {
      loaded: true,
      path: "E:/demo/sample.lg",
    },
    project_store: {
      getState: () => {
        return {
          files: {},
          items: create_test_items(),
        };
      },
    },
    project_change_signal: create_project_change_signal(0, { updatedSections: [] }),
    settings_snapshot: {},
    refresh_project_snapshot: vi.fn(),
    runtime_snapshot: { revision: 0, owner: null },
  };
}

// 空 changes 仍经过真实写入结果契约。
function create_project_write_result() {
  return {
    accepted: true,
    changes: [],
  };
}

/** 按请求顺序安排后端响应。 */
function enqueue_api_response(path: string, responder: ApiRouteResponder): void {
  const queue = api_route_queues.get(path) ?? [];
  queue.push(responder);
  api_route_queues.set(path, queue);
}

/** 分发文件操作与查询的预定响应。 */
function setup_api_fetch_mock(): void {
  vi.mocked(api_fetch).mockImplementation(async (path: string, body = {}) => {
    const queue = api_route_queues.get(path);
    const responder = queue?.shift();
    if (responder !== undefined) {
      return typeof responder === "function" ? await responder(body) : responder;
    }

    if (path === "/api/workbench/snapshot") {
      return create_workbench_query_response();
    }
    if (path === "/api/workbench/files/preview") {
      return { files: [] };
    }
    return create_project_write_result();
  });
}

/**
 * 从可变项目仓库派生 mock 快照，使写入后的刷新能观察到新事实。
 */
function create_workbench_query_response() {
  const state = runtime_fixture.current.project_store.getState();
  const files = Object.values(state.files ?? {}).flatMap((value) => {
    if (typeof value !== "object" || value === null) {
      return [];
    }
    const file = value as { file_path?: unknown; file_type?: unknown; sort_index?: unknown };
    const file_path = read_json_string(file.file_path);
    if (file_path === "") {
      return [];
    }
    return [
      {
        file_path,
        file_type: read_json_string(file.file_type, "TXT"),
        sort_index: Number(file.sort_index ?? 0),
      },
    ];
  });
  const items = [...(state.items?.values() ?? [])];
  const entries = files.map((file) => {
    return {
      ...file,
      progress: {
        total_items: items.filter((item) => item.file_path === file.file_path).length,
        completed_count: 0,
        skipped_count: 0,
        pending_count: items.filter((item) => item.file_path === file.file_path).length,
        completion_percent: 0,
      },
    };
  });

  return {
    projectPath: runtime_fixture.current.project_snapshot.path,
    sectionRevisions: state.revisions?.sections ?? {
      files: 1,
      items: 2,
    },
    snapshot: {
      entries,
    },
  };
}

/** 记录可见反馈，保持测试与消息宿主解耦。 */
function create_toast_fixture(): ToastFixture {
  return {
    push_toast: vi.fn(),
    // 与真实实现一致地返回任务结果，导入流程依赖预览返回值。
    run_modal_progress_toast: vi.fn(
      async (options: { task: () => Promise<unknown> }) => await options.task(),
    ),
  };
}

/** 提供项目状态写入口及刷新回调。 */
function create_project_store_state(items: Record<string, ProjectItemPublicRecord>) {
  return {
    project: {
      path: "E:/demo/sample.lg",
      loaded: true,
    },
    files: {
      "old.txt": {
        file_path: "old.txt",
        file_type: "TXT",
        sort_index: 0,
      },
    },
    items: create_test_items(items),
    quality: {
      glossary: { entries: [], enabled: true, mode: "default", revision: 0 },
      pre_replacement: { entries: [], enabled: true, mode: "default", revision: 0 },
      post_replacement: { entries: [], enabled: true, mode: "default", revision: 0 },
      text_preserve: { entries: [], enabled: true, mode: "default", revision: 0 },
    },
    prompts: {
      translation: { text: "", enabled: true, revision: 0 },
    },

    proofreading: {
      revision: 0,
    },
    batch_translation: {},
    revisions: {
      projectRevision: 1,
      sections: {
        files: 1,
        items: 2,
      },
    },
  };
}

/** 构造文件操作所需的条目事实。 */
function create_project_item(args: {
  item_id: number;
  src?: string;
  dst?: string;
  file_path?: string;
  status?: ProjectItemPublicRecord["status"];
}): ProjectItemPublicRecord {
  return {
    item_id: args.item_id,
    file_path: args.file_path ?? "old.txt",
    row_number: args.item_id,
    src: args.src ?? "",
    dst: args.dst ?? "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    file_type: "TXT",
    status: args.status ?? "PROCESSED",
  };
}

describe("useWorkbenchPageState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest_state: ReturnType<typeof useWorkbenchPageState> | null = null;

  beforeEach(() => {
    api_route_queues.clear();
    setup_api_fetch_mock();
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
    }

    container?.remove();
    container = null;
    root = null;
    latest_state = null;
    runtime_fixture.current = create_runtime_fixture();

    toast_fixture.current = create_toast_fixture();
    workbench_picker_fixture.current.pickSourceFilePaths.mockReset();
    vi.mocked(api_fetch).mockReset();
    api_route_queues.clear();
  });

  /** 订阅工作台 Hook 供行为断言消费。 */
  function WorkbenchProbe(): JSX.Element | null {
    latest_state = useWorkbenchPageState();
    return null;
  }

  /** 等待 React 与异步回包完成当前提交。 */
  async function flush_async_updates(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
    });
  }

  /** 重复渲染同一 Hook 实例，保留刷新竞态场景。 */
  async function render_hook(): Promise<void> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }

    await act(async () => {
      root?.render(createElement(WorkbenchProbe));
    });
    await flush_async_updates();
  }

  it("最后一次信号与工作台无关时仍会在首次挂载全量刷新", async () => {
    runtime_fixture.current = {
      ...runtime_fixture.current,
      project_store: {
        getState: () => {
          return {
            files: {
              "chapter01.txt": {
                file_path: "chapter01.txt",
                file_type: "TXT",
                sort_index: 1,
              },
            },
            items: create_test_items({
              "1": create_project_item({
                item_id: 1,
                file_path: "chapter01.txt",
                status: "EXCLUDED",
              }),
            }),
          };
        },
      },
      project_change_signal: create_project_change_signal(1, { updatedSections: ["quality"] }),
    };
    await render_hook();

    expect(latest_state?.cache_status).toBe("ready");
    expect(latest_state?.settled_project_path).toBe("E:/demo/sample.lg");
    expect(latest_state?.entries.map((entry) => entry.file_path)).toEqual(["chapter01.txt"]);
  });

  it("全选全部文件时可以删除全部文件", async () => {
    runtime_fixture.current = {
      ...runtime_fixture.current,
      project_store: {
        getState: () => {
          return {
            files: {
              "chapter01.txt": {
                file_path: "chapter01.txt",
                file_type: "TXT",
                sort_index: 1,
              },
              "chapter02.txt": {
                file_path: "chapter02.txt",
                file_type: "TXT",
                sort_index: 2,
              },
            },
            items: create_test_items(),
          };
        },
      },
      project_change_signal: create_project_change_signal(1),
    };
    await render_hook();

    await act(async () => {
      latest_state?.apply_table_selection({
        selected_row_ids: ["chapter01.txt", "chapter02.txt"],
        active_row_id: "chapter02.txt",
        anchor_row_id: "chapter01.txt",
      });
    });

    expect(latest_state?.can_delete_selected_files).toBe(true);

    act(() => {
      latest_state?.request_delete_selected_files();
    });

    expect(latest_state?.dialog_state).toMatchObject({
      kind: "delete-file",
      file_paths: ["chapter01.txt", "chapter02.txt"],
    });
  });

  it("选择器添加文件会委托到同一条按路径解析流程", async () => {
    workbench_picker_fixture.current.pickSourceFilePaths.mockResolvedValue({
      canceled: false,
      paths: ["E:/demo/new.txt"],
    });
    enqueue_api_response("/api/workbench/files/preview", {
      files_revision: 1,
      files: [
        {
          source_path: "E:/demo/new.txt",
          file_path: "new.txt",
          conflict: false,
        },
      ],
    });
    await render_hook();

    await act(async () => {
      await latest_state?.request_add_file();
    });

    expect(latest_state?.dialog_state.kind).toBe("inherit-import-files");
    expect(api_fetch).toHaveBeenCalledWith("/api/workbench/files/preview", {
      source_paths: ["E:/demo/new.txt"],
    });
  });

  it("拖拽失败提示会复用全局 drop warning 文案", async () => {
    await render_hook();

    act(() => {
      latest_state?.notify_add_file_drop_issue("multiple");
      latest_state?.notify_add_file_drop_issue("unavailable");
    });

    expect(toast_fixture.current.push_toast).toHaveBeenNthCalledWith(
      1,
      "warning",
      "app.drop.multiple_unavailable",
    );
    expect(toast_fixture.current.push_toast).toHaveBeenNthCalledWith(
      2,
      "warning",
      "app.drop.unavailable",
    );
  });

  it("文件重置失败保留确认弹窗并可重试", async () => {
    runtime_fixture.current = {
      ...runtime_fixture.current,
      project_store: { getState: () => create_project_store_state({}) },
    };
    enqueue_api_response("/api/workbench/file/reset", () => {
      throw new Error("failed");
    });
    enqueue_api_response("/api/workbench/file/reset", create_project_write_result());
    await render_hook();
    act(() => latest_state?.request_reset_file("old.txt"));
    expect(latest_state?.dialog_state.kind).toBe("reset-file");
    await act(async () => {
      await latest_state?.confirm_dialog();
    });
    expect(latest_state?.dialog_state).toMatchObject({ kind: "reset-file", submitting: false });
    await act(async () => {
      await latest_state?.confirm_dialog();
    });
    expect(api_fetch).toHaveBeenCalledWith("/api/workbench/file/reset", {
      file_paths: ["old.txt"],
      expected_section_revisions: { files: 1, items: 2 },
    });
    expect(latest_state?.dialog_state.kind).toBeNull();
    expect(toast_fixture.current.push_toast).toHaveBeenLastCalledWith(
      "success",
      "app.feedback.operation_success",
    );
  });

  it("文件改名遇到占用时提示冲突并保留弹窗以供重试", async () => {
    runtime_fixture.current = {
      ...runtime_fixture.current,
      project_store: { getState: () => create_project_store_state({}) },
    };
    enqueue_api_response("/api/workbench/file/rename", () => {
      throw new DesktopApiError({
        code: "request.validation_failed",
        details: { conflicts: [{ conflict: "other.txt", files: ["old.txt", "other.txt"] }] },
      });
    });
    enqueue_api_response("/api/workbench/file/rename", create_project_write_result());
    await render_hook();
    act(() => latest_state?.request_rename_file("old.txt"));
    await act(async () => {
      await latest_state?.confirm_rename_file("other.txt");
    });
    expect(latest_state?.dialog_state).toMatchObject({ kind: "rename-file", submitting: false });
    expect(toast_fixture.current.push_toast).toHaveBeenCalledExactlyOnceWith(
      "warning",
      expect.any(String),
    );
    await act(async () => {
      await latest_state?.confirm_rename_file("new.txt");
    });
    expect(api_fetch).toHaveBeenCalledWith("/api/workbench/file/rename", {
      file_path: "old.txt",
      new_file_path: "new.txt",
      expected_section_revisions: { files: 1, items: 2 },
    });
    expect(latest_state?.dialog_state.kind).toBeNull();
  });

  it("选择不继承会直接提交 import-files", async () => {
    workbench_picker_fixture.current.pickSourceFilePaths.mockResolvedValue({
      canceled: false,
      paths: ["E:/demo/new.txt"],
    });
    enqueue_api_response("/api/workbench/files/preview", {
      files_revision: 1,
      files: [
        {
          source_path: "E:/demo/new.txt",
          file_path: "new.txt",
          conflict: false,
        },
      ],
    });
    enqueue_api_response("/api/workbench/files/import", create_project_write_result());
    runtime_fixture.current = {
      ...runtime_fixture.current,
      project_store: {
        getState: () => create_project_store_state({}),
      },
    };
    await render_hook();

    await act(async () => {
      await latest_state?.request_add_file();
    });
    await render_hook();
    await act(async () => {
      await latest_state?.secondary_dialog();
    });

    expect(api_fetch).toHaveBeenCalledWith(
      "/api/workbench/files/import",
      expect.objectContaining({
        files: [
          expect.objectContaining({
            source_path: "E:/demo/new.txt",
            file_path: "new.txt",
          }),
        ],
        conflict_action: "skip",
        inheritance_mode: "none",
        expected_section_revisions: {
          files: 1,
          items: 2,
        },
      }),
    );
  });
});
