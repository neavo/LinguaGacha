import { normalize_setting_snapshot } from "@domain/setting";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import type {
  SettingsSnapshot,
  SettingsSnapshotPayload,
} from "@frontend/app/state/desktop-state-context";
import { useFunctionSettingsState } from "@frontend/pages/function-settings-page/use-function-settings-state";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

const { push_error_toast_mock, translate } = vi.hoisted(() => ({
  push_error_toast_mock: vi.fn(),
  translate: (key: string) => key,
}));
const snap = (overrides: Partial<SettingsSnapshot> = {}): SettingsSnapshot =>
  normalize_setting_snapshot({
    app_language: "ZH",
    request_timeout: 300,
    mtool_optimizer_enable: false,
    ...overrides,
  });

function create_fixture() {
  return {
    settings_snapshot: snap(),
    apply_settings_snapshot: vi.fn((payload: SettingsSnapshotPayload) => {
      const next = normalize_setting_snapshot(payload.settings);
      fixture.current = { ...fixture.current, settings_snapshot: next };
      return next;
    }),
    commit_project_write: vi.fn(),
    refresh_settings: vi.fn(async () => fixture.current.settings_snapshot),
  };
}
const fixture = { current: create_fixture() };

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => fixture.current,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_error_toast_mock,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: translate }),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: vi.fn(),
  report_renderer_error: vi.fn(async () => undefined),
  DesktopApiError: class DesktopApiError extends Error {},
}));

describe("useFunctionSettingsState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let state: ReturnType<typeof useFunctionSettingsState> | null = null;

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    state = null;
    fixture.current = create_fixture();
    push_error_toast_mock.mockClear();
    vi.mocked(api_fetch).mockReset();
  });

  function Probe() {
    state = useFunctionSettingsState();
    return null;
  }

  async function render_hook(): Promise<void> {
    if (container === null) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => root?.render(createElement(Probe)));
  }

  it("应用设置独立保存、隔离忙碌态，失败回滚且仅通知一次", async () => {
    await render_hook();
    expect(fixture.current.refresh_settings).toHaveBeenCalledTimes(1);

    vi.mocked(api_fetch)
      .mockResolvedValueOnce({ settings: snap({ prompt_enhancement_enable: false }) } as never)
      .mockResolvedValueOnce({ settings: snap({ request_timeout: 600 }) } as never)
      .mockResolvedValueOnce({ settings: snap({ preceding_lines_threshold: 3 }) } as never);
    await act(async () => {
      await state!.update_boolean_setting("prompt_enhancement_enable", false);
    });
    await act(async () => {
      await state!.update_request_timeout(600);
    });
    await act(async () => {
      await state!.update_preceding_lines_threshold(3);
    });
    expect(fixture.current.commit_project_write).not.toHaveBeenCalled();

    const failed = Promise.withResolvers<never>();
    vi.mocked(api_fetch).mockReturnValueOnce(failed.promise);
    let save!: Promise<void>;
    await act(async () => {
      save = state!.update_following_lines_threshold(4);
    });
    expect(state!.snapshot.following_lines_threshold).toBe(4);
    expect(state!.pending_state.following_lines_threshold).toBe(true);
    expect(state!.pending_state.preceding_lines_threshold).toBe(false);

    await act(async () => {
      failed.reject(new Error("save failed"));
      await save;
    });
    expect(state!.snapshot).toMatchObject({
      preceding_lines_threshold: 3,
      following_lines_threshold: 0,
    });
    expect(state!.pending_state.following_lines_threshold).toBe(false);
    expect(push_error_toast_mock).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.save_failed",
      expect.any(Error),
    );
    expect(vi.mocked(api_fetch).mock.calls).toEqual([
      ["/api/settings/update", { prompt_enhancement_enable: false }],
      ["/api/settings/update", { request_timeout: 600 }],
      ["/api/settings/update", { preceding_lines_threshold: 3 }],
      ["/api/settings/update", { following_lines_threshold: 4 }],
    ]);
  });

  it("固定目录独立选择并分别标记选择与保存忙碌，取消和失败保留原设置", async () => {
    vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock());
    fixture.current.settings_snapshot = snap({
      project_fixed_path: "E:/projects",
      translation_fixed_path: "E:/translations",
    });
    const pick_pending = Promise.withResolvers<{ canceled: boolean; paths: string[] }>();
    const save_pending = Promise.withResolvers<unknown>();
    const pick = vi
      .spyOn(window.desktopApp, "pickDirectory")
      .mockResolvedValueOnce({ canceled: true, paths: [] })
      .mockReturnValueOnce(pick_pending.promise)
      .mockResolvedValueOnce({ canceled: false, paths: ["E:/other"] });

    await render_hook();
    await act(async () => state!.update_project_save_mode("FIXED"));
    expect(api_fetch).not.toHaveBeenCalled();

    vi.mocked(api_fetch).mockReturnValueOnce(save_pending.promise);
    let save_mode!: Promise<void>;
    act(() => {
      save_mode = state!.update_translation_save_mode("FIXED");
    });
    expect(state!.choosing_directory).toEqual({
      project_save_mode: false,
      translation_save_mode: true,
    });
    await act(async () => {
      pick_pending.resolve({ canceled: false, paths: ["E:/new"] });
      await Promise.resolve();
    });
    expect(state!.pending_state.translation_save_mode).toBe(true);
    expect(state!.pending_state.project_save_mode).toBe(false);
    await act(async () => {
      save_pending.resolve({
        settings: snap({
          project_fixed_path: "E:/projects",
          translation_save_mode: "FIXED",
          translation_fixed_path: "E:/new",
        }),
      });
      await save_mode;
    });
    expect(state!.pending_state.translation_save_mode).toBe(false);

    // 重复选择同一已激活模式不再重弹目录选择；另一字段保存失败时回滚原值。
    await act(async () => state!.update_translation_save_mode("FIXED"));
    expect(pick).toHaveBeenCalledTimes(2);
    vi.mocked(api_fetch).mockRejectedValueOnce(new Error("save failed"));
    await act(async () => state!.update_project_save_mode("FIXED"));
    expect(state!.snapshot).toMatchObject({
      project_save_mode: "MANUAL",
      project_fixed_path: "E:/projects",
      translation_fixed_path: "E:/new",
    });
    expect(push_error_toast_mock).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.save_failed",
      expect.any(Error),
    );
    expect(pick.mock.calls.map(([path]) => path)).toEqual([
      "E:/projects",
      "E:/translations",
      "E:/projects",
    ]);
  });
});
