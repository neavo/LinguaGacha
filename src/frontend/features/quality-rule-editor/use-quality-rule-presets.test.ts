import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useQualityRulePresets } from "./use-quality-rule-presets";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  apply: vi.fn(),
  toast: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (actual) => ({
  ...(await actual<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    project_snapshot: { path: "project.lg" },
    settings_snapshot: { glossary_default_preset: "user:old.json" },
    apply_settings_snapshot: mocks.apply,
    refresh_settings: mocks.refresh,
  }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (k: string) => k }),
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));

let root: Root | null = null;
let current!: ReturnType<typeof useQualityRulePresets<"glossary">>;

function Probe({ ready = true }: { ready?: boolean }) {
  current = useQualityRulePresets("glossary", [], ready);
  return null;
}

const render = async (ready = true) => {
  root ??= createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(Probe, { ready })));
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  vi.clearAllMocks();
});

it("未就绪或非法名称阻止保存，重命名以后端回包同步预设与默认设置", async () => {
  // 未就绪时无法打开或提交保存。
  await render(false);
  await act(async () => current.request_save_preset());
  expect(current.preset_input_state.open).toBe(false);

  await render(true);
  mocks.api.mockResolvedValueOnce({
    builtin_presets: [],
    user_presets: [
      { name: "CON", file_name: "CON.json", virtual_id: "user:CON.json", type: "user" },
    ],
  });
  await act(async () => current.open_preset_menu());
  await act(async () => current.request_save_preset());
  await act(async () => current.update_preset_input_value("CON"));
  mocks.api.mockClear();
  await act(async () => current.submit_preset_input());
  expect(current.preset_input_state.input.error_message).toBe("app.feedback.invalid_file_name");
  expect(mocks.api).not.toHaveBeenCalled();

  // 打开命名框后内容失活，提交仍被拦截。
  await act(async () => current.update_preset_input_value("valid"));
  await render(false);
  await act(async () => current.submit_preset_input());
  expect(mocks.api).not.toHaveBeenCalled();

  // 重命名只发单命令并同步预设和默认引用。
  await render(true);
  const renamed = {
    builtin_presets: [],
    user_presets: [
      { name: "new", file_name: "new.json", virtual_id: "user:new.json", type: "user" },
    ],
    settings: { glossary_default_preset: "user:new.json" },
  };
  mocks.api.mockResolvedValueOnce(renamed);
  await act(async () =>
    current.request_rename_preset({ name: "old", virtual_id: "user:old.json", type: "user" }),
  );
  await act(async () => current.update_preset_input_value("new"));
  await act(async () => current.submit_preset_input());
  expect(mocks.api).toHaveBeenCalledExactlyOnceWith("/api/quality/rules/presets/rename", {
    rule_type: "glossary",
    virtual_id: "user:old.json",
    new_name: "new",
  });
  expect(mocks.apply).toHaveBeenCalledWith(renamed);
  expect(current.preset_items.map((item) => item.virtual_id)).toEqual(["user:new.json"]);
});

it("保存预设按实际失败阶段反馈保存或刷新错误并保留输入框", async () => {
  await render(true);
  for (const [refresh_failed, expected_title] of [
    [false, "app.feedback.save_failed"],
    [true, "app.feedback.load_failed"],
  ] as const) {
    mocks.toast.mockClear();
    mocks.api.mockReset().mockRejectedValue(new Error("Preset failed"));
    if (refresh_failed) mocks.api.mockResolvedValueOnce({});
    await act(async () => current.request_save_preset());
    await act(async () => current.update_preset_input_value("new"));
    await act(async () => current.submit_preset_input());
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(expected_title, expect.any(Error));
    expect(current.preset_input_state).toMatchObject({ open: true, submitting: false });
  }
});
