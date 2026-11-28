import { expect, it, vi } from "vitest";
import { uploaded_file } from "../../../../test/agent-upload-fixture";
import { AgentInputDraft } from "./agent-input-draft";
import type { api_upload } from "@frontend/app/desktop/desktop-api";

it("组件退订后上传继续，正文和混排顺序保留", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
  const upload = vi.fn();
  upload.mockReturnValueOnce(pending.promise);
  const draft = new AgentInputDraft(upload);
  const unsubscribe = draft.subscribe(vi.fn());
  const appended = draft.append([new File(["text"], "notes.txt")]);
  draft.write({
    text: "正在输入",
    attachments: [
      ...draft.read().attachments,
      { kind: "response_annotation", selectedText: "引用", comment: "" },
    ],
  });
  unsubscribe();
  pending.resolve(uploaded_file("notes", null));
  await appended;
  expect(draft.read()).toEqual({
    text: "正在输入",
    attachments: [
      uploaded_file("notes", null),
      { kind: "response_annotation", selectedText: "引用", comment: "" },
    ],
  });
});

it("失败项原位重试，移除或清空后迟到结果不会回填", async () => {
  const upload = vi.fn();
  upload.mockRejectedValueOnce(new Error("offline"));
  const draft = new AgentInputDraft(upload);
  await draft.append([new File([], "empty.bin")]);
  expect(draft.read().attachments[0]).toMatchObject({ status: "failed" });
  const item = draft.read().attachments[0]!;
  if (item.kind !== "upload") throw new Error("missing upload");
  const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
  upload.mockReturnValueOnce(pending.promise);
  draft.retry(item.id);
  await Promise.resolve();
  const signal = upload.mock.calls.at(-1)![2] as AbortSignal;
  draft.clear();
  expect(signal.aborted).toBe(true);
  pending.resolve(uploaded_file("late"));
  await Promise.resolve();
  await Promise.resolve();
  expect(draft.read().attachments).toEqual([]);
});

it("上传完成后按附件身份保留本机来源，并随转正草稿交接", async () => {
  const upload: typeof api_upload = async <data_type>() => uploaded_file("image") as data_type;
  const source = new AgentInputDraft(upload);
  const target = new AgentInputDraft(upload);
  const file = new File(["image"], "image.png");
  vi.stubGlobal("desktopApp", { getPathForFile: () => "E:/sources/image.png" });

  await source.append([file]);
  const attachment = source.read().attachments[0];
  if (attachment?.kind !== "file") throw new Error("missing uploaded attachment");
  expect(source.read_source_path(attachment.uploadId)).toBe("E:/sources/image.png");

  source.copy_to(target);
  expect(target.read()).toEqual(source.read());
  expect(target.read_source_path(attachment.uploadId)).toBe("E:/sources/image.png");
  target.clear();
  expect(target.read_source_path(attachment.uploadId)).toBeNull();
  vi.unstubAllGlobals();
});
