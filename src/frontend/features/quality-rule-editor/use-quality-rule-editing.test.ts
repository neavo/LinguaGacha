import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { push_error_toast as push_toast } from "@frontend/app/feedback/desktop-toast";
import { useQualityRuleEditing } from "./use-quality-rule-editing";

const api = vi.hoisted(() => vi.fn(async () => ({ accepted: true, changes: [] })));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    commit_project_write: (req: { run: () => Promise<unknown> }) => req.run(),
  }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => `resolved:${key}` }),
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: vi.fn(),
  push_toast: vi.fn(),
}));

const entries = [{ entry_id: "original", src: "foo", info: "old" }];
let editing!: ReturnType<typeof useQualityRuleEditing<"text_preserve">>;
let root: Root | null = null;

function Probe({ ready = true }: { ready?: boolean }) {
  editing = useQualityRuleEditing({
    ready,
    rule_type: "text_preserve",
    project_path: "project.lg",
    entries,
    section_revision: 1,
    readonly: false,
    reorder_disabled: false,
    empty_entry: { src: "", info: "" },
    normalize: (entry) => entry,
    validate: () => null,
    selection: {
      selected_row_ids: [],
      active_row_id: null,
      anchor_row_id: null,
      set_selection_state: vi.fn(),
      restore_selection_state: vi.fn(),
      clear_selection_state: vi.fn(),
    },
    refresh: async () => undefined,
    set_result_refresh: vi.fn(),
    close_preset_menu: vi.fn(),
    export_file_name: "rules.json",
  });
  return null;
}

const render = async (ready = true) => {
  root ??= createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(Probe, { ready })));
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  api.mockReset().mockResolvedValue({ accepted: true, changes: [] });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("重复规则取消恢复草稿、覆盖沿用目标身份，相同内容静默结束不提交", async () => {
  await render(true);
  await act(async () => editing.open_create_dialog());
  await act(async () => editing.update_dialog_draft({ src: "foo", info: "old" }));
  await act(async () => editing.save_dialog_entry());
  expect(editing.import_confirm_state.open).toBe(false);
  expect(api).not.toHaveBeenCalled();

  await act(async () => editing.open_create_dialog());
  await act(async () => editing.update_dialog_draft({ src: "foo", info: "new" }));
  await act(async () => editing.save_dialog_entry());
  expect(editing.import_confirm_state).toMatchObject({ open: true, allow_skip: false });

  await act(async () => editing.close_import_duplicate_confirm());
  expect(editing.dialog_state).toMatchObject({
    open: true,
    draft_entry: { src: "foo", info: "new" },
  });

  await act(async () => editing.save_dialog_entry());
  await act(async () => editing.import_duplicate_overwrite());
  expect(api).toHaveBeenCalledWith("/api/quality/rules/update", {
    rule_type: "text_preserve",
    expected_section_revisions: { quality: 1 },
    entries: [expect.objectContaining({ entry_id: "original", src: "foo", info: "new" })],
  });
});

it("未就绪时阻止编辑/写入/导出，导入导出与保存失败均上报原始错误", async () => {
  const pick = vi.fn(async () => ({ canceled: false, paths: ["rules.json"] }));
  vi.stubGlobal("desktopApp", { pickGlossaryExportPath: pick });

  await render(false);
  await act(async () => {
    editing.open_create_dialog();
    await editing.save_entries_snapshot([{ ...entries[0]!, info: "new" }]);
    await editing.update_meta({ mode: "custom" });
    await editing.export_entries_from_picker();
  });
  expect(editing.dialog_state.open).toBe(false);
  expect(api).not.toHaveBeenCalled();
  expect(pick).not.toHaveBeenCalled();

  await render(true);
  const error = new Error("Unexpected failure");
  for (const run of [
    () => editing.import_entries_from_path("rules.json"),
    () => editing.export_entries_from_picker(),
    () => editing.save_entries_snapshot([{ ...entries[0]!, info: "new" }]),
    () => editing.apply_preset("user:rules.json"),
  ]) {
    vi.mocked(push_toast).mockClear();
    api.mockRejectedValueOnce(error);
    await act(async () => {
      await run();
    });
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(expect.any(String), error);
  }
});
