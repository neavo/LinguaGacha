import { expect, it, vi } from "vitest";
import { uploaded_file } from "../../../../test/agent-upload-fixture";
import { AgentInputDraft } from "./agent-input-draft";

it("切换路由时上传继续，引用追加到最新正文末尾并交接本机来源", async () => {
  const file = uploaded_file("image");
  const pending = Promise.withResolvers<typeof file>();
  const upload = vi.fn().mockReturnValueOnce(pending.promise);
  const draft = new AgentInputDraft(upload);
  const insert = vi.fn();
  const unbind = draft.bind_reference_insertion(insert);
  vi.stubGlobal("desktopApp", { getPathForFile: () => "E:/sources/image.png" });
  try {
    const uploading = draft.upload_images([new File([], "image.png")], vi.fn());
    expect(draft.read()).toEqual({ text: "", pending_uploads: 1 });
    unbind();
    draft.write("最新正文");
    pending.resolve(file);
    await uploading;
    expect(insert).not.toHaveBeenCalled();
    expect(draft.read()).toEqual({
      text: '最新正文 @image("uploads/image.png")',
      pending_uploads: 0,
    });
    const target = new AgentInputDraft(upload);
    draft.copy_to(target);
    expect(target.read()).toEqual(draft.read());
    expect(target.read_source_path(file.path)).toBe("E:/sources/image.png");
    target.clear();
    expect(target.read_source_path(file.path)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("失败释放额度，取消后忽略迟到结果且跳过未开始的上传", async () => {
  const error = new Error("offline");
  const on_error = vi.fn();
  const upload = vi.fn().mockRejectedValueOnce(error);
  const draft = new AgentInputDraft(upload);
  const image = new File([], "image.png");
  await draft.upload_images([image], on_error);
  expect(on_error).toHaveBeenCalledExactlyOnceWith(error);
  expect(draft.is_empty()).toBe(true);

  const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
  upload.mockReturnValueOnce(pending.promise);
  const uploading = draft.upload_images([image, image], on_error);
  expect(draft.read().pending_uploads).toBe(2);
  await Promise.resolve();
  const signal = upload.mock.calls.at(-1)![2] as AbortSignal;
  draft.clear();
  expect(signal.aborted).toBe(true);
  pending.resolve(uploaded_file("late"));
  await uploading;
  expect(draft.read()).toEqual({ text: "", pending_uploads: 0 });
  expect(upload).toHaveBeenCalledTimes(2);
});
