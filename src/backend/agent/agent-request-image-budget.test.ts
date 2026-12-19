import type { Context, ImageContent } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
  DEFAULT_REQUEST_IMAGE_LIMIT,
  narrow_request_image_limit,
  prepare_request_images,
  requires_jpeg_request_images,
} from "./agent-request-image-budget";

/** 用不同数据标识顺序，无需解码真实图片。 */
function images(count: number, size = 600): ImageContent[] {
  return Array.from({ length: count }, (_, i) => ({
    type: "image",
    mimeType: "image/webp",
    data: String(i).padStart(size, "x"),
  }));
}

it("无图跳过预算，未超限复用上下文，超限只改请求中的旧图", async () => {
  const text = { type: "text" as const, text: "说明" };
  expect(
    await prepare_request_images({ messages: [{ role: "user", content: [text], timestamp: 1 }] }),
  ).toBeNull();
  const [a, b, c, d] = images(4);
  const context: Context = {
    messages: [
      { role: "user", timestamp: 1, content: [a!, text, b!] },
      {
        role: "toolResult",
        toolName: "workspace_run",
        toolCallId: "call",
        isError: false,
        timestamp: 2,
        content: [c!, d!],
      },
    ],
  };
  const original = structuredClone(context);
  const project = (await prepare_request_images(context))!;
  expect(project(DEFAULT_REQUEST_IMAGE_LIMIT).context).toBe(context);
  const result = project({ ...DEFAULT_REQUEST_IMAGE_LIMIT, max_images: 1 });
  const notice = expect.objectContaining({ type: "text" });
  expect(result.context.messages).toMatchObject([
    { content: [notice, text] },
    { toolCallId: "call", content: [notice, d] },
  ]);
  expect(context).toEqual(original);
});

it("追加图片时在同一块内保留相同历史前缀", async () => {
  const pictures = images(10);
  const project = async (count: number) =>
    (await prepare_request_images({
      messages: [{ role: "user", timestamp: 1, content: pictures.slice(0, count) }],
    }))!({ ...DEFAULT_REQUEST_IMAGE_LIMIT, max_images: 8 });
  const first = await project(9);
  const second = await project(10);
  expect(first.sent_images).toBe(7);
  expect(second.context.messages[0]!.content.slice(0, -1)).toEqual(
    first.context.messages[0]!.content,
  );
});

it("字节预算包含每条消息的占位，最后一块未满时保留仍能放下的图片", async () => {
  const messages = images(4).map((image) => ({
    role: "user" as const,
    content: [image],
    timestamp: 1,
  }));
  const limit = { ...DEFAULT_REQUEST_IMAGE_LIMIT, max_bytes: 1800 };
  const result = (await prepare_request_images({ messages }))!(limit);
  expect(result.sent_images).toBe(1);
  expect(result.estimated_bytes).toBeLessThanOrEqual(limit.max_bytes);

  // 正文占据大部分预算，剩下的两张小图合计也不足一块。
  const small = (await prepare_request_images({
    systemPrompt: "文".repeat(1170),
    messages: [{ role: "user", timestamp: 1, content: images(2, 100) }],
  }))!({ ...limit, max_bytes: 4000 });
  expect(small.sent_images).toBe(1);
});

it("字节超限按实测和估算中较小者收紧，忽略网关文案中的数字", () => {
  const projection = { sent_images: 4, estimated_bytes: 8000 };
  const narrow = (request_bytes: number) =>
    narrow_request_image_limit(
      DEFAULT_REQUEST_IMAGE_LIMIT,
      projection,
      "openai-responses",
      { http_status: 400, request_bytes },
      "decoded body exceeds 50331648 bytes",
    );
  expect(narrow(6000)?.max_bytes).toBe(4500);
  expect(narrow(12000)?.max_bytes).toBe(6000);
});

it("只在 Mistral 3051 缺少有效张数时逐步降限，至少保留一张", () => {
  const narrow = (error: string, sent_images = 4, api = "mistral-conversations") =>
    narrow_request_image_limit(
      DEFAULT_REQUEST_IMAGE_LIMIT,
      { sent_images, estimated_bytes: 8000 },
      api,
      { http_status: 400 },
      error,
    );
  const fallback = '{"code":3051}';
  expect(narrow(fallback)?.max_images).toBe(3);
  expect(narrow(fallback, 1)).toBeNull();
  expect(narrow(fallback, 4, "openai-responses")).toBeNull();
  expect(narrow('{"code":"3050","message":"Model only supports text input."}')).toBeNull();
});

it("自定义供应商仅在直连 Vercel 官方主机时转码", () => {
  const provider = "openai-compatible";
  expect(
    requires_jpeg_request_images({ provider, baseUrl: "https://ai-gateway.vercel.sh/v1" }),
  ).toBe(true);
  expect(
    requires_jpeg_request_images({ provider, baseUrl: "https://ai-gateway.vercel.sh.example/v1" }),
  ).toBe(false);
});

it("JPEG 变小时不补发旧图，已有 JPEG 原样保留", async () => {
  const [old, current, last] = images(3);
  const jpeg = { ...last!, mimeType: "image/jpeg" };
  const limit = { ...DEFAULT_REQUEST_IMAGE_LIMIT, max_bytes: 1800 };
  const convert = vi.fn(async () => "small");
  const project = await prepare_request_images(
    {
      messages: [{ role: "user", timestamp: 1, content: [old!, current!, jpeg] }],
    },
    { limit, convert },
  );
  expect(convert).toHaveBeenCalledOnce();
  expect(convert).toHaveBeenCalledWith(Buffer.from(current!.data, "base64"));
  expect(project!(limit).context.messages[0]!.content).toMatchObject([
    { type: "text" },
    { type: "image", mimeType: "image/jpeg", data: "small" },
    jpeg,
  ]);
});

it("工具图片转码后超限时继续撤图，同一条消息只提示一次", async () => {
  const limit = { ...DEFAULT_REQUEST_IMAGE_LIMIT, max_bytes: 1800 };
  const project = await prepare_request_images(
    {
      messages: [
        {
          role: "toolResult",
          timestamp: 1,
          toolCallId: "call",
          toolName: "workspace_run",
          isError: false,
          content: images(3),
        },
      ],
    },
    { limit, convert: async () => "x".repeat(1100) },
  );
  const result = project!(limit);
  expect(result.estimated_bytes).toBeLessThanOrEqual(limit.max_bytes);
  expect(result.context.messages[0]!.content).toMatchObject([
    { type: "text" },
    { type: "image", mimeType: "image/jpeg" },
  ]);
});
