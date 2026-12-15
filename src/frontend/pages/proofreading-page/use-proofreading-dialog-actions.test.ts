import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apply_project_item_manual_update } from "@shared/project/project-item-update";
import type { ProofreadingProjectWriteRunner } from "./proofreading-page-state-contract";
import { useProofreadingDialogActions } from "./use-proofreading-dialog-actions";
import type {
  ProofreadingClientItem,
  ProofreadingContextPage,
} from "@shared/proofreading/proofreading-types";
import {
  build_project_item_public_record,
  create_item,
  type ProjectItemPublicRecord,
} from "@domain/item";

const push_toast = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: push_toast }));

const base_item: ProofreadingClientItem = {
  item_id: 1,
  row_id: "1",
  file_path: "chapter.txt",
  internal_file_path: null,
  row_number: 1,
  src: "原文",
  dst: "译文",
  name_src: null,
  name_dst: null,
  status: "NONE",
  warnings: [],
  glossary_applications: [],
};

const saved_record = build_project_item_public_record(
  create_item({ id: 1, row: 1, src: "原文", dst: "已保存译文", name_src: "角色" }),
);

describe("useProofreadingDialogActions", () => {
  let root: Root;
  let container: HTMLDivElement;
  let state: ReturnType<typeof useProofreadingDialogActions> | null;
  const read_items = vi.fn<() => Promise<ProofreadingClientItem[]>>();
  const read_context = vi.fn<() => Promise<ProofreadingContextPage>>();
  const options = {
    list_revisions: { items: 7, proofreading: 1 },
    visible_item_by_id: new Map([["1", base_item]]),
    read_items_by_row_ids: read_items,
    read_context,
    read_raw_item: vi.fn<() => Promise<ProjectItemPublicRecord>>(async () => saved_record),
    run_project_write: vi.fn<ProofreadingProjectWriteRunner>(async () => true),
    t: (key: string) => key,
  };

  function Probe(): null {
    state = useProofreadingDialogActions(options);
    return null;
  }

  beforeEach(() => {
    state = null;
    read_items.mockReset().mockResolvedValue([base_item]);
    read_context.mockReset().mockResolvedValue({ rows: [], has_before: false, has_after: false });
    options.read_raw_item.mockReset().mockResolvedValue(saved_record);
    options.run_project_write.mockReset().mockResolvedValue(true);
    push_toast.mockReset();
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render_hook(): Promise<void> {
    await act(async () => root.render(createElement(Probe)));
  }

  it("无差异时跳过写入，有姓名差异时提交并标记完成，保存失败保留弹窗", async () => {
    const current = { ...base_item, status: "NONE", name_dst: "旧名" };
    read_items.mockResolvedValue([current]);
    await render_hook();

    await act(async () => state?.open_edit_dialog("1"));
    await act(async () => {
      expect(await state?.save_dialog_draft()).toBe(true);
    });
    expect(options.run_project_write).not.toHaveBeenCalled();
    expect(state?.dialog_state.open).toBe(true);

    options.run_project_write.mockResolvedValueOnce(false);
    act(() => state?.update_dialog_draft({ name_dst: "新名" }));
    await act(async () => state?.save_dialog_entry());
    expect(state?.dialog_state).toMatchObject({
      open: true,
      pending: false,
      draft_item: { name_dst: "新名" },
    });

    await act(async () => state?.save_dialog_entry());
    const change = options.run_project_write.mock.calls.at(-1)![0].plan!.request_body.changes![0]!;
    expect(change).toEqual({ item_id: 1, name_dst: "新名" });
    expect(apply_project_item_manual_update(current, change)).toMatchObject({
      status: "PROCESSED",
      name_dst: "新名",
    });
    expect(state?.dialog_state.open).toBe(false);
  });

  it("详情读取失败提示并保留编辑态，并发保存互斥且卸载后中止提交", async () => {
    read_items.mockRejectedValueOnce(new Error("详情失败"));
    await render_hook();
    await act(async () => state?.open_edit_dialog("1"));
    expect(state?.dialog_state.open).toBe(false);
    expect(push_toast).toHaveBeenCalledTimes(1);

    push_toast.mockClear();
    await act(async () => state?.open_edit_dialog("1"));
    act(() => state?.update_dialog_draft({ dst: "未保存译文" }));
    read_items.mockRejectedValueOnce(new Error("读取失败"));
    await act(async () => state?.save_dialog_entry());
    expect(push_toast).toHaveBeenCalledTimes(1);
    expect(state?.dialog_state).toMatchObject({ open: true, draft_item: { dst: "未保存译文" } });

    push_toast.mockClear();
    const pending_read = Promise.withResolvers<ProofreadingClientItem[]>();
    read_items.mockReturnValueOnce(pending_read.promise);
    let saving: Promise<void> | undefined;
    await act(async () => {
      saving = state?.save_dialog_entry();
      await state?.save_dialog_entry();
    });
    expect(read_items).toHaveBeenCalledTimes(4);

    await act(async () => root.unmount());
    await act(async () => {
      pending_read.resolve([base_item]);
      await saving;
    });
    expect(options.run_project_write).not.toHaveBeenCalled();
    expect(push_toast).not.toHaveBeenCalled();
  });

  it("上下文视图支持失败重试并丢弃重开前的迟到请求", async () => {
    const stale = Promise.withResolvers<ProofreadingContextPage>();
    const fresh = Promise.withResolvers<ProofreadingContextPage>();
    const fresh_page: ProofreadingContextPage = {
      rows: [base_item],
      has_before: true,
      has_after: false,
    };
    read_context
      .mockRejectedValueOnce(new Error("failed"))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);

    await render_hook();
    await act(async () => state?.open_edit_dialog("1"));
    await act(async () => state?.open_dialog_view("context"));
    expect(state?.dialog_state.view).toMatchObject({ kind: "context", status: "error" });

    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    act(() => {
      first = state?.open_dialog_view("context");
      state?.return_to_edit();
      second = state?.open_dialog_view("context");
    });
    await act(async () => {
      stale.resolve({ rows: [], has_before: false, has_after: false });
      await first;
    });
    expect(state?.dialog_state.view).toMatchObject({ kind: "context", status: "loading" });

    await act(async () => {
      fresh.resolve(fresh_page);
      await second;
    });
    expect(state?.dialog_state.view).toEqual({
      kind: "context",
      status: "ready",
      page: fresh_page,
    });
  });

  it("原始数据展示已保存快照并保留编辑草稿，离场/切换目标/切换视图后忽略迟到响应", async () => {
    const current_item = { ...saved_record, extra_field: { nested: [null, "", false] } };
    const updated_item = { ...saved_record, dst: "新保存译文" };
    options.read_raw_item
      .mockRejectedValueOnce(new Error("读取失败"))
      .mockResolvedValueOnce(current_item)
      .mockResolvedValueOnce(updated_item);

    await render_hook();
    await act(async () => state?.open_edit_dialog("1"));
    act(() => state?.update_dialog_draft({ dst: "草稿", name_dst: "草稿姓名" }));

    await act(async () => state?.open_dialog_view("raw-data"));
    expect(state?.dialog_state.view).toEqual({ kind: "raw-data", status: "error" });
    expect(push_toast).toHaveBeenCalledTimes(1);

    await act(async () => state?.open_dialog_view("raw-data"));
    expect(state?.dialog_state.view).toEqual({
      kind: "raw-data",
      status: "ready",
      text: JSON.stringify(current_item, null, 2),
    });
    act(() => {
      state?.return_to_edit();
      state?.update_dialog_draft({ dst: "继续编辑" });
    });
    await act(async () => state?.open_dialog_view("raw-data"));
    expect(state?.dialog_state.view).toMatchObject({
      kind: "raw-data",
      status: "ready",
      text: JSON.stringify(updated_item, null, 2),
    });
    act(() => state?.return_to_edit());
    expect(state?.dialog_state.draft_item).toEqual({ dst: "继续编辑", name_dst: "草稿姓名" });

    // 返回/切视图/切目标/关闭后迟到失败不覆盖视图也不弹窗
    push_toast.mockClear();
    for (const action of ["return", "view", "target", "close"] as const) {
      if (!state?.dialog_state.open) await act(async () => state?.open_edit_dialog("1"));
      const req = Promise.withResolvers<ProjectItemPublicRecord>();
      options.read_raw_item.mockReturnValueOnce(req.promise);
      let reading: Promise<void> | undefined;
      act(() => {
        reading = state?.open_dialog_view("raw-data");
      });
      if (action === "return") act(() => state?.return_to_edit());
      if (action === "close") act(() => state?.reset_dialog());
      if (action === "target")
        act(() => state?.show_dialog_item({ ...base_item, item_id: 2, row_id: "2" }));
      if (action === "view") {
        read_context.mockResolvedValueOnce({
          rows: [base_item],
          has_before: false,
          has_after: false,
        });
        await act(async () => state?.open_dialog_view("context"));
      }
      const snap = state?.dialog_state;
      await act(async () => {
        req.reject(new Error("迟到失败"));
        await reading;
      });
      expect(state?.dialog_state).toEqual(snap);
      expect(push_toast).not.toHaveBeenCalled();
    }
  });
});
