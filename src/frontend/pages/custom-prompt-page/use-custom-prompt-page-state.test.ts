import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import type { SettingsSnapshotPayload } from "@frontend/app/state/desktop-state-context";
import { useCustomPromptPageState } from "@frontend/pages/custom-prompt-page/use-custom-prompt-page-state";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

const { push_toast_mock, dismiss_toast_mock } = vi.hoisted(() => ({
  push_toast_mock: vi.fn(() => 1),
  dismiss_toast_mock: vi.fn(),
}));

let runtime_fixture: {
  project_snapshot: { loaded: boolean; path: string };
  settings_snapshot: { app_language: string; translation_custom_prompt_default_preset: string };
  apply_settings_snapshot: ReturnType<typeof vi.fn>;
  commit_project_write: ReturnType<typeof vi.fn>;
  runtime_snapshot: { revision: number; owner: "batch_translation" | "agent" | null };
};

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => runtime_fixture,
  useRuntimeSnapshot: () => runtime_fixture.runtime_snapshot,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast_mock,
  push_toast: push_toast_mock,
  dismiss_toast: dismiss_toast_mock,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (import_original) => ({
  ...(await import_original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: vi.fn(),
}));

describe("useCustomPromptPageState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest_state: ReturnType<typeof useCustomPromptPageState> | null = null;

  beforeEach(() => {
    let prompts_revision = 3;
    runtime_fixture = {
      project_snapshot: { loaded: true, path: "E:/demo/project.lg" },
      settings_snapshot: {
        app_language: "ZH",
        translation_custom_prompt_default_preset: "builtin/default.txt",
      },
      apply_settings_snapshot: vi.fn((payload: SettingsSnapshotPayload) => payload),
      commit_project_write: vi.fn(async ({ run }: { run: () => Promise<unknown> }) => {
        const payload = await run();
        prompts_revision += 1;
        return {
          payload,
          write_result: {
            accepted: true,
            changes: [
              {
                source: "quality_prompt_save",
                projectPath: "E:/demo/project.lg",
                projectRevision: prompts_revision,
                updatedSections: ["prompts"],
                qualityStatisticsScope: "all",
                sectionRevisions: { prompts: prompts_revision },
                eventId: `test-${prompts_revision}`,
              },
            ],
          },
        };
      }),
      runtime_snapshot: { revision: 0, owner: null },
    };
    push_toast_mock.mockClear();
    dismiss_toast_mock.mockClear();
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock(),
    });
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    latest_state = null;
    vi.mocked(api_fetch).mockReset();
  });

  function Probe(): null {
    latest_state = useCustomPromptPageState();
    return null;
  }

  async function render_hook(): Promise<void> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () => root?.render(createElement(Probe)));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function install_api(
    options: {
      initial_enabled?: boolean;
      read_failure_source?: "file" | "preset";
      save_handler?: (body: Record<string, unknown>) => unknown;
      user_presets?: Array<{ name: string; virtual_id: string; type: "user" }>;
    } = {},
  ): void {
    vi.mocked(api_fetch).mockImplementation(async (path, body = {}) => {
      if (path === "/api/quality/prompts/template") {
        return {
          template: { default_text: "默认提示词", prefix_text: "前缀", suffix_text: "后缀" },
        } as never;
      }
      if (path === "/api/quality/prompts/view") {
        return {
          prompt: { text: "  项目提示词  ", enabled: options.initial_enabled ?? false },
          sectionRevisions: { prompts: 3 },
        } as never;
      }
      if (path === "/api/quality/prompts/import") {
        if (options.read_failure_source === "file") throw new Error("文件读取失败");
        return { text: "  导入提示词  " } as never;
      }
      if (path === "/api/quality/prompts/presets/read") {
        if (options.read_failure_source === "preset") throw new Error("预设读取失败");
        return { text: "  导入提示词  " } as never;
      }
      if (path === "/api/quality/prompts/save") {
        return (await options.save_handler?.(body as Record<string, unknown>)) as never;
      }
      if (path === "/api/quality/prompts/presets") {
        return { builtin_presets: [], user_presets: options.user_presets ?? [] } as never;
      }
      if (
        path === "/api/quality/prompts/presets/save" ||
        path === "/api/quality/prompts/presets/delete"
      ) {
        return {} as never;
      }
      throw new Error(`unexpected path: ${path}`);
    });
  }

  function get_save_payloads(): Record<string, unknown>[] {
    return vi
      .mocked(api_fetch)
      .mock.calls.filter(([path]) => path === "/api/quality/prompts/save")
      .map(([, body]) => body as Record<string, unknown>);
  }

  async function trigger_import(source: "file" | "preset"): Promise<void> {
    if (source === "file") {
      Object.defineProperty(window, "desktopApp", {
        configurable: true,
        value: create_desktop_bridge_api_mock({
          methods: {
            pickPromptImportFilePath: async () => ({
              canceled: false,
              paths: ["E:/demo/import.txt"],
            }),
          },
        }),
      });
      await act(async () => {
        await latest_state?.import_prompt_from_picker();
      });
      return;
    }
    await act(async () => latest_state?.set_preset_menu_open(true));
    await act(async () => {
      await latest_state?.apply_preset("builtin:demo.txt");
    });
  }

  it.each([
    ["file", true],
    ["preset", false],
  ] as const)("%s 导入保留当前启用态(%s)并直接落盘", async (source, initial_enabled) => {
    install_api({ initial_enabled });
    await render_hook();
    expect(latest_state).toMatchObject({
      template: { default_text: "默认提示词", prefix_text: "前缀", suffix_text: "后缀" },
      prompt_text: "  项目提示词  ",
      enabled: initial_enabled,
    });

    await trigger_import(source);

    expect(get_save_payloads()).toMatchObject([
      { text: "  导入提示词  ", enabled: initial_enabled },
    ]);
    expect(latest_state).toMatchObject({
      confirm_state: { kind: null },
      prompt_text: "  导入提示词  ",
      enabled: initial_enabled,
    });
    if (source === "file") {
      expect(push_toast_mock).toHaveBeenCalledWith("success", "app.feedback.import_success");
    } else {
      expect(push_toast_mock).not.toHaveBeenCalled();
      expect(latest_state?.preset_menu_open).toBe(false);
    }
  });

  it.each(["file", "preset"] as const)("%s 导入在读取或保存失败时保留原状态", async (source) => {
    install_api({ read_failure_source: source });
    await render_hook();

    await trigger_import(source);
    expect(get_save_payloads()).toHaveLength(0);
    expect(push_toast_mock).toHaveBeenCalledExactlyOnceWith(
      source === "file" ? "app.feedback.import_failed" : "app.feedback.load_failed",
      expect.any(Error),
    );
    if (source === "preset") expect(latest_state?.preset_menu_open).toBe(true);

    push_toast_mock.mockClear();
    install_api({
      save_handler: () => {
        throw new Error("保存失败");
      },
    });
    await trigger_import(source);
    expect(get_save_payloads()).toHaveLength(1);
    expect(push_toast_mock).toHaveBeenCalledTimes(1);
    expect(latest_state).toMatchObject({
      confirm_state: { kind: null },
      prompt_text: "  项目提示词  ",
      enabled: false,
    });
  });

  it("导出前先保存草稿且保存失败时中止导出；重置确认保留启用态", async () => {
    let fail_save = true;
    install_api({
      initial_enabled: true,
      save_handler: () => {
        if (fail_save) throw new Error("保存失败");
      },
    });
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock({
        methods: {
          pickPromptExportFilePath: async () => ({
            canceled: false,
            paths: ["E:/demo/export.txt"],
          }),
        },
      }),
    });
    await render_hook();

    await act(async () => latest_state?.update_prompt_text("尚未保存的新正文"));
    await act(async () => {
      await latest_state?.export_prompt_from_picker();
    });
    expect(api_fetch).not.toHaveBeenCalledWith("/api/quality/prompts/export", expect.anything());

    fail_save = false;
    await act(async () => {
      latest_state?.set_preset_menu_open(true);
      latest_state?.request_reset_prompt();
    });
    expect(latest_state?.confirm_state).toEqual({ kind: "reset", submitting: false });
    await act(async () => {
      await latest_state?.confirm_pending_action();
    });
    expect(get_save_payloads().at(-1)).toMatchObject({ text: null, enabled: true });
    expect(latest_state).toMatchObject({ confirm_state: { kind: null }, preset_menu_open: false });
  });

  it("预设生命周期：默认标记随设置同步、非法名称拦截、覆盖确认与删除确认", async () => {
    const preset = { name: "重复", virtual_id: "user:重复.txt", type: "user" as const };
    const removable = { name: "待删除", virtual_id: "user:待删除.txt", type: "user" as const };
    const bad_preset = { name: "bad?", virtual_id: "user:bad?.txt", type: "user" as const };
    install_api({ user_presets: [preset, removable, bad_preset] });
    await render_hook();

    await act(async () => latest_state?.open_preset_menu());
    expect(latest_state?.preset_items[0]?.is_default).toBe(false);

    runtime_fixture.settings_snapshot = {
      ...runtime_fixture.settings_snapshot,
      translation_custom_prompt_default_preset: preset.virtual_id,
    };
    await render_hook();
    expect(latest_state?.preset_items[0]?.is_default).toBe(true);

    // 非法名称即便撞名已有预设也停留在输入框且不发请求
    await act(async () => {
      latest_state?.request_save_preset();
      latest_state?.update_preset_input_value("bad?");
    });
    vi.mocked(api_fetch).mockClear();
    await act(async () => latest_state?.submit_preset_input());
    expect(latest_state?.preset_input_state.input.error_message).toBe(
      "app.feedback.invalid_file_name",
    );
    expect(api_fetch).not.toHaveBeenCalled();

    // 同名合法预设触发覆盖确认并保存
    await act(async () => latest_state?.update_preset_input_value("重复"));
    await act(async () => latest_state?.submit_preset_input());
    expect(latest_state?.confirm_state).toEqual({
      kind: "overwrite-preset",
      preset_input_value: "重复",
      submitting: false,
    });
    await act(async () => latest_state?.confirm_pending_action());
    expect(api_fetch).toHaveBeenCalledWith(
      "/api/quality/prompts/presets/save",
      expect.objectContaining({ name: "重复" }),
    );
    expect(latest_state?.preset_input_state.open).toBe(false);

    // 删除预设确认携带 virtual_id 并关闭
    await act(async () => latest_state?.request_delete_preset(removable));
    expect(latest_state?.confirm_state).toEqual({
      kind: "delete-preset",
      target_virtual_id: "user:待删除.txt",
      submitting: false,
    });
    await act(async () => latest_state?.confirm_pending_action());
    expect(api_fetch).toHaveBeenCalledWith("/api/quality/prompts/presets/delete", {
      virtual_id: "user:待删除.txt",
    });
    expect(latest_state?.confirm_state).toEqual({ kind: null });
  });
});
