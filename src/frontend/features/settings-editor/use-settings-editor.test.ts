import { normalize_setting_snapshot } from "@domain/setting";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import type {
  SettingsSnapshot,
  SettingsSnapshotPayload,
} from "@frontend/app/state/desktop-state-context";
import { useSettingsEditor } from "./use-settings-editor";

type EditorSnapshot = Pick<SettingsSnapshot, "prompt_enhancement_enable" | "request_timeout">;
const PENDING_FIELDS = ["prompt_enhancement_enable", "request_timeout"] as const;
const push_toast = vi.hoisted(() => vi.fn());

const create_snapshot = (overrides: Partial<SettingsSnapshot> = {}): SettingsSnapshot =>
  normalize_setting_snapshot({
    app_language: "ZH",
    request_timeout: 300,
    prompt_enhancement_enable: false,
    ...overrides,
  });

function create_runtime() {
  return {
    settings_snapshot: create_snapshot(),
    apply_settings_snapshot: vi.fn((payload: SettingsSnapshotPayload) => {
      const next = normalize_setting_snapshot(payload.settings);
      runtime.current = { ...runtime.current, settings_snapshot: next };
      return next;
    }),
    refresh_settings: vi.fn(async () => runtime.current.settings_snapshot),
  };
}

const runtime = { current: create_runtime() };

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => runtime.current,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast,
  push_toast,
}));
const translate = (k: string) => k;
vi.mock("@frontend/app/locale/locale-context", () => ({ useI18n: () => ({ t: translate }) }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: vi.fn(),
  report_renderer_error: vi.fn(async () => undefined),
  DesktopApiError: class DesktopApiError extends Error {},
}));

const select_snapshot = (s: SettingsSnapshot): EditorSnapshot => ({
  prompt_enhancement_enable: s.prompt_enhancement_enable,
  request_timeout: s.request_timeout,
});

describe("useSettingsEditor", () => {
  let root: Root | null = null;
  let state!: ReturnType<typeof useSettingsEditor<EditorSnapshot, (typeof PENDING_FIELDS)[number]>>;

  function Probe() {
    state = useSettingsEditor({ select_snapshot, pending_fields: PENDING_FIELDS });
    return null;
  }

  const render_hook = async () => {
    root ??= createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(createElement(Probe));
      await Promise.resolve();
    });
  };

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    runtime.current = create_runtime();
    push_toast.mockReset();
    vi.mocked(api_fetch).mockReset();
  });

  it("同步上下文投影，并发编辑中单字段失败仅回滚该字段并保留其他在途编辑", async () => {
    const bool_req = Promise.withResolvers<SettingsSnapshotPayload>();
    const timeout_req = Promise.withResolvers<SettingsSnapshotPayload>();
    vi.mocked(api_fetch).mockImplementation(async (_path, body) =>
      "prompt_enhancement_enable" in (body ?? {}) ? bool_req.promise : timeout_req.promise,
    );
    await render_hook();

    let bool_save!: Promise<SettingsSnapshot | null>;
    let timeout_save!: Promise<SettingsSnapshot | null>;
    await act(async () => {
      bool_save = state.commit_update("prompt_enhancement_enable", {
        prompt_enhancement_enable: true,
      });
      await Promise.resolve();
    });
    await act(async () => {
      timeout_save = state.commit_update("request_timeout", { request_timeout: 600 });
      await Promise.resolve();
    });
    expect(state.snapshot).toEqual({ prompt_enhancement_enable: true, request_timeout: 600 });
    expect(state.pending_state).toEqual({ prompt_enhancement_enable: true, request_timeout: true });

    bool_req.reject(new Error("update_failed"));
    await act(async () => {
      await bool_save;
    });
    expect(state.snapshot).toEqual({ prompt_enhancement_enable: false, request_timeout: 600 });
    expect(state.pending_state).toEqual({
      prompt_enhancement_enable: false,
      request_timeout: true,
    });
    expect(push_toast).toHaveBeenCalledWith("app.feedback.save_failed", expect.any(Error));

    timeout_req.resolve({
      settings: create_snapshot({ prompt_enhancement_enable: false, request_timeout: 601 }),
    });
    await act(async () => {
      await timeout_save;
    });
    expect(state.snapshot).toEqual({ prompt_enhancement_enable: false, request_timeout: 601 });
    expect(state.pending_state).toEqual({
      prompt_enhancement_enable: false,
      request_timeout: false,
    });
  });

  it("刷新失败保留当前投影并反馈刷新错误", async () => {
    runtime.current.refresh_settings = vi.fn(async () => {
      throw new Error("refresh_failed");
    });
    await render_hook();
    expect(state.snapshot).toEqual({ prompt_enhancement_enable: false, request_timeout: 300 });
    expect(push_toast).toHaveBeenCalledWith("app.feedback.refresh_failed", expect.any(Error));
  });
});
