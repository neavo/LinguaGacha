import { expect, it, vi } from "vitest";
import { uploaded_file } from "../../test/agent-upload-fixture";
import { prepare_agent_message } from "./agent-message-input";
import { AGENT_MESSAGE_IMAGE_LIMIT } from "../../shared/agent";

it("正文原位保留，图片按路径首次出现顺序去重并编码", async () => {
  const text =
    '比较 @image("uploads/second.png") 和 @upload_file("uploads/sheet.png") 与 @image("uploads/first.png")，再看 @image("uploads/second.png") @annotation("旧回复")';
  const files = [uploaded_file("first"), uploaded_file("second")];
  const result = await prepare_agent_message(
    { text },
    {
      find_by_path: (path) => files.find((file) => file.path === path),
      read_image: (id) => Buffer.from(id),
    },
    {
      prepare: async (bytes) => ({
        data: Buffer.from(bytes).toString(),
        mimeType: "image/webp",
        width: 1,
        height: 1,
        originalWidth: 1,
        originalHeight: 1,
      }),
    },
  );
  expect(result.text).toBe(text);
  expect(result.images.map((image) => image.data)).toEqual(["second", "first"]);
});

it.each([
  { text: '@image("uploads/missing.png")', code: "file.not_found" },
  { text: '@image("uploads/text.png")', code: "file.not_found" },
  {
    text: Array.from(
      { length: AGENT_MESSAGE_IMAGE_LIMIT + 1 },
      (_, index) => '@image("uploads/' + index.toString() + '.png")',
    ).join(" "),
    code: "request.validation_failed",
  },
])("无效或超限的图片在读取前被拒绝", async ({ text, code }) => {
  const read_image = vi.fn();
  await expect(
    prepare_agent_message(
      { text },
      {
        find_by_path: (path) =>
          path === "uploads/text.png" ? uploaded_file("text", null) : undefined,
        read_image,
      },
      { prepare: vi.fn() },
    ),
  ).rejects.toMatchObject({ code });
  expect(read_image).not.toHaveBeenCalled();
});
