import type { Context, ImageContent } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
  DEFAULT_REQUEST_IMAGE_LIMIT,
  narrow_request_image_limit,
  prepare_request_images,
  requires_jpeg_request_images,
  resolve_request_image_limit,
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
  expect(result.omitted).toBe(3);
  expect(result.sent_images).toBe(1);
  expect(result.context.messages).toMatchObject([
    { content: [notice, text] },
    { toolCallId: "call", content: [notice, d] },
  ]);
  expect(context).toEqual(original);
});

it("超限时按双水位整条回撤旧消息，后续追加在缓冲内保持历史前缀稳定", async () => {
  const limit = { ...DEFAULT_REQUEST_IMAGE_LIMIT, max_images: 8 };
  const messages = [
    { role: "user" as const, timestamp: 1, content: images(3, 600) },
    { role: "user" as const, timestamp: 2, content: images(3, 600) },
    { role: "user" as const, timestamp: 3, content: images(1, 600) },
    { role: "user" as const, timestamp: 4, content: images(2, 600) },
    { role: "user" as const, timestamp: 5, content: images(2, 600) },
    { role: "user" as const, timestamp: 6, content: images(2, 600) },
  ];

  // 前 4 条共 9 张超 8 张（低水位 4 张）：撤 5 张虽达标但落在第 2 条中间，顺手整条撤完前 2 条（6 张），保留第 3、4 条（3 张）。
  const first = (await prepare_request_images({ messages: messages.slice(0, 4) }))!(limit);
  expect(first.omitted).toBe(6);
  expect(first.sent_images).toBe(3);

  // 后续追加到第 5、6 条（5 张、7 张）且沿用已撤下界时，未超上限则前缀完全不变。
  const second = (await prepare_request_images(
    { messages: messages.slice(0, 5) },
    { floor: first.omitted },
  ))!(limit);
  const third = (await prepare_request_images({ messages }, { floor: second.omitted }))!(limit);
  expect(second.omitted).toBe(6);
  expect(second.sent_images).toBe(5);
  expect(second.context.messages.slice(0, 4)).toEqual(first.context.messages);
  expect(third.omitted).toBe(6);
  expect(third.sent_images).toBe(7);
  expect(third.context.messages.slice(0, 5)).toEqual(second.context.messages);
});

it("大文本或小张数上限下保护最新含图消息，单条超限时只撤最少必要张数", async () => {
  // 正文占去大部分字节，撤完旧消息后刚好满足上限，不能为凑低水位误撤本轮 2 张新图。
  const big_text = (await prepare_request_images({
    systemPrompt: "a".repeat(3200),
    messages: [
      { role: "user", timestamp: 1, content: images(2, 600) },
      { role: "user", timestamp: 2, content: images(2, 600) },
    ],
  }))!({ ...DEFAULT_REQUEST_IMAGE_LIMIT, max_bytes: 5000 });
  expect(big_text.omitted).toBe(2);
  expect(big_text.sent_images).toBe(2);
  expect(big_text.estimated_bytes).toBeLessThanOrEqual(5000);

  // 1 旧图 + 4 新图在 4 张上限下只撤 1 旧图，完整保留全部 4 张新图。
  const small_count = (await prepare_request_images({
    messages: [
      { role: "user", timestamp: 1, content: images(1) },
      { role: "user", timestamp: 2, content: images(4) },
    ],
  }))!({ ...DEFAULT_REQUEST_IMAGE_LIMIT, max_images: 4 });
  expect(small_count.omitted).toBe(1);
  expect(small_count.sent_images).toBe(4);

  // 单条最新消息自身超限时，只在最新消息内裁掉最少必要张数。
  const single_overflow = (await prepare_request_images({
    messages: [{ role: "user", timestamp: 1, content: images(4) }],
  }))!({ ...DEFAULT_REQUEST_IMAGE_LIMIT, max_images: 2 });
  expect(single_overflow.omitted).toBe(2);
  expect(single_overflow.sent_images).toBe(2);
});

it("字节预算包含每条消息的占位，撤光图片仍超限时回退纯文本", async () => {
  const messages = images(4).map((image) => ({
    role: "user" as const,
    content: [image],
    timestamp: 1,
  }));
  const limit = { ...DEFAULT_REQUEST_IMAGE_LIMIT, max_bytes: 1800 };
  const result = (await prepare_request_images({ messages }))!(limit);
  expect(result.sent_images).toBe(1);
  expect(result.estimated_bytes).toBeLessThanOrEqual(limit.max_bytes);

  const text_only = (await prepare_request_images({
    systemPrompt: "文".repeat(1500),
    messages: [{ role: "user", timestamp: 1, content: images(2, 100) }],
  }))!({ ...limit, max_bytes: 4000 });
  expect(text_only.sent_images).toBe(0);
  expect(text_only.omitted).toBe(2);
});

it("字节超限识别 413 与代理 400 变体，按实测和估算中较小者收紧", () => {
  const projection = { sent_images: 4, estimated_bytes: 8000 };
  const narrow = (request_bytes: number, error: string, http_status = 400) =>
    narrow_request_image_limit(
      DEFAULT_REQUEST_IMAGE_LIMIT,
      projection,
      "openai-responses",
      { http_status, request_bytes },
      error,
    );
  expect(narrow(6000, "", 413)?.max_bytes).toBe(4500);
  expect(narrow(6000, "decoded body exceeds 50331648 bytes")?.max_bytes).toBe(4500);
  expect(narrow(12000, "decoded body exceeds 50331648 bytes")?.max_bytes).toBe(6000);
  expect(narrow(6000, '{"error":{"type":"request_too_large"}}')?.max_bytes).toBe(4500);
  expect(narrow(6000, "400 Payload Too Large")?.max_bytes).toBe(4500);
});

it("跨协议识别多图张数超限，排除体积、像素、0 上限与非多图错误", () => {
  const narrow = (
    error: string,
    sent_images = 8,
    api: "mistral-conversations" | "openai-responses" = "openai-responses",
  ) =>
    narrow_request_image_limit(
      DEFAULT_REQUEST_IMAGE_LIMIT,
      { sent_images, estimated_bytes: 8000 },
      api,
      { http_status: 400 },
      error,
    );
  expect(narrow("At most 5 image blocks are supported per request.")?.max_images).toBe(5);
  expect(narrow("too many images provided: 8. Maximum allowed is 4 images")?.max_images).toBe(4);
  expect(narrow("Too many images in request")?.max_images).toBe(6);
  expect(narrow("Too many images in request", 1)).toBeNull();
  expect(narrow('{"code":3051}', 4, "mistral-conversations")?.max_images).toBe(3);
  expect(narrow('{"code":3051}', 1, "mistral-conversations")).toBeNull();
  expect(narrow('{"code":3051}', 4, "openai-responses")).toBeNull();
  expect(narrow("At most 0 images are allowed")).toBeNull();
  expect(narrow("Image exceeds maximum size of 5 MB")).toBeNull();
  expect(narrow("Images exceed the max of 5 MB")).toBeNull();
  expect(narrow("Images have a limit of 2048 px")).toBeNull();
  expect(
    narrow(
      '{"code":"3050","message":"Model only supports text input."}',
      4,
      "mistral-conversations",
    ),
  ).toBeNull();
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

it("目录收紧时撤下旧图，已探明的网关张数上限仍生效", async () => {
  const project = (await prepare_request_images({
    messages: [
      { role: "user", timestamp: 1, content: images(2) },
      { role: "user", timestamp: 2, content: images(1) },
    ],
  }))!;
  const route = { max_images: 2, max_bytes: 5000 };
  const model = { inputLimits: { maxRequestBytes: 1600 } };
  expect(project(resolve_request_image_limit(model)).sent_images).toBe(1);
  expect(resolve_request_image_limit(model, route)).toMatchObject({ max_images: 2 });
  expect(resolve_request_image_limit({ inputLimits: { maxRequestBytes: 10000 } }, route)).toEqual(
    route,
  );
});

it("单调下界阻止旧图复活，JPEG 变小时不补发旧图且已有 JPEG 原样保留", async () => {
  const [old, current, last] = images(3);
  const jpeg = { ...last!, mimeType: "image/jpeg" };
  const limit = { ...DEFAULT_REQUEST_IMAGE_LIMIT, max_bytes: 1800 };
  const convert = vi.fn(async () => "small");
  const project = await prepare_request_images(
    {
      messages: [{ role: "user", timestamp: 1, content: [old!, current!, jpeg] }],
    },
    { jpeg: { limit, convert } },
  );
  expect(convert).toHaveBeenCalledOnce();
  expect(convert).toHaveBeenCalledWith(current);
  expect(project!(limit).context.messages[0]!.content).toMatchObject([
    { type: "text" },
    { type: "image", mimeType: "image/jpeg", data: "small" },
    jpeg,
  ]);

  // 即使当前预算宽松，显式下界仍保持已省略旧图不复活。
  const pinned = (await prepare_request_images(
    { messages: [{ role: "user", timestamp: 1, content: images(4) }] },
    { floor: 2 },
  ))!(DEFAULT_REQUEST_IMAGE_LIMIT);
  expect(pinned.omitted).toBe(2);
  expect(pinned.sent_images).toBe(2);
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
    { jpeg: { limit, convert: async () => "x".repeat(1100) } },
  );
  const result = project!(limit);
  expect(result.estimated_bytes).toBeLessThanOrEqual(limit.max_bytes);
  expect(result.context.messages[0]!.content).toMatchObject([
    { type: "text" },
    { type: "image", mimeType: "image/jpeg" },
  ]);
});
