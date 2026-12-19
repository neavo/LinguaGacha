import type { Api, Context, Message } from "@earendil-works/pi-ai";
import { read_json_record, read_json_string } from "../../domain/json";
import type { AgentModelRequestInfo } from "./agent-runtime-log";

export type AgentRequestImageLimit = Readonly<{ max_bytes: number; max_images: number }>;
export const DEFAULT_REQUEST_IMAGE_LIMIT: AgentRequestImageLimit = Object.freeze({
  max_bytes: 30 * 1024 * 1024, // 为 32 MiB 网关上限预留协议差异。
  max_images: 100,
});

const IMAGE_OVERHEAD = 128; // Base64 之外的供应商封装估值，单位为字节。
const TEXT_OVERHEAD = 32;
const MESSAGE_OVERHEAD = 64;
const BLOCKS = 4; // 每次尽量撤掉整块，减少后续追加图片时的前缀变化。
const RETRY_RATIO = 0.75;
const MISTRAL_IMAGE_LIMIT = "3051";

type Projection = Readonly<{ context: Context; sent_images: number; estimated_bytes: number }>;

/** 同一条消息只在第一张被省略的图片处提示一次。 */
function notice(count: number): string {
  return `[Earlier images omitted due to request limits: ${count}]`;
}

/** 只复制受影响的消息，保留图文顺序、工具调用身份和原始历史。 */
function omit_images(context: Context, remaining: number): Context {
  const messages = context.messages.map((message): Message => {
    if (
      !remaining ||
      message.role === "assistant" ||
      message.role === "system" ||
      typeof message.content === "string"
    )
      return message;
    const first = message.content.findIndex((part) => part.type === "image");
    if (first < 0) return message;
    const before = remaining;
    const content = message.content.filter((part) => {
      if (!remaining || part.type !== "image") return true;
      remaining--;
      return false;
    });
    content.splice(first, 0, { type: "text", text: notice(before - remaining) });
    return { ...message, content };
  });
  return { ...context, messages };
}

/** 无图时跳过正文估算。带图时只计量一次，降限重试始终从同一份历史投影。 */
export function prepare_request_images(context: Context) {
  const images: { bytes: number; saved: number }[] = [];
  let total = 0;
  for (const message of context.messages) {
    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      typeof message.content === "string"
    )
      continue;
    let count = 0;
    let notice_bytes = 0;
    for (const part of message.content) {
      if (part.type !== "image") continue;
      const bytes = part.data.length + IMAGE_OVERHEAD;
      // 第一张撤图要扣除新增占位的开销，后续只需更新计数。
      count++;
      const next_notice_bytes = Buffer.byteLength(notice(count)) + TEXT_OVERHEAD;
      images.push({ bytes, saved: bytes - (next_notice_bytes - notice_bytes) });
      notice_bytes = next_notice_bytes;
      total += bytes;
    }
  }
  if (!images.length) return null;

  // 不序列化图片或仅供界面使用的工具详情。系统消息也可能携带提示词和工具声明。
  total += Buffer.byteLength(context.systemPrompt ?? "");
  if (context.tools) total += Buffer.byteLength(JSON.stringify(context.tools));
  for (const message of context.messages) {
    if (message.role === "assistant" || message.role === "system") {
      total += Buffer.byteLength(JSON.stringify(message));
      continue;
    }
    total += MESSAGE_OVERHEAD;
    if (message.role === "toolResult")
      total += Buffer.byteLength(message.toolName) + Buffer.byteLength(message.toolCallId);
    if (typeof message.content === "string") total += Buffer.byteLength(message.content);
    else
      for (const part of message.content)
        if (part.type === "text") total += Buffer.byteLength(part.text) + TEXT_OVERHEAD;
  }

  /** 从最旧图片开始对齐到首个满足双限的块尾，最后一块未满时只撤必要的图片。 */
  return function project(limit: AgentRequestImageLimit): Projection {
    if (images.length <= limit.max_images && total <= limit.max_bytes)
      return { context, sent_images: images.length, estimated_bytes: total };

    const block_images = Math.floor(limit.max_images / BLOCKS);
    const block_bytes = Math.floor(limit.max_bytes / BLOCKS);
    let bytes = total;
    let count = 0;
    let size = 0;
    let minimum: { cut: number; bytes: number } | undefined;
    for (const [index, image] of images.entries()) {
      bytes -= image.saved;
      size += image.bytes;
      count++;
      const end = index + 1;
      const full = count >= block_images || size >= block_bytes;
      if (images.length - end <= limit.max_images && bytes <= limit.max_bytes) {
        if (!minimum || full) minimum = { cut: end, bytes };
        if (full) break;
      }
      if (full) {
        count = 0;
        size = 0;
      }
    }
    // 即使撤光图片仍超限，也要给原有的纯文本恢复流程一次机会。
    const { cut, bytes: estimated_bytes } = minimum ?? { cut: images.length, bytes };
    return {
      context: omit_images(context, cut),
      sent_images: images.length - cut,
      estimated_bytes,
    };
  };
}

/** 只接受明确的字节超限或 Mistral 的图片张数错误，其余错误沿用 SDK 恢复流程。 */
export function narrow_request_image_limit(
  limit: AgentRequestImageLimit,
  projection: Pick<Projection, "sent_images" | "estimated_bytes">,
  api: Api,
  info: Pick<AgentModelRequestInfo, "http_status" | "request_bytes">,
  error = "",
): AgentRequestImageLimit | null {
  const { sent_images, estimated_bytes } = projection;
  if (!sent_images) return null;
  if (info.http_status === 413 || /decoded body exceeds \d+ bytes/i.test(error)) {
    // 实测载荷可能大于估算值，按较小值收紧才能让下一次投影继续撤图。
    const rejected = Math.min(info.request_bytes || estimated_bytes, estimated_bytes);
    return { ...limit, max_bytes: Math.floor(rejected * RETRY_RATIO) };
  }
  if (api !== "mistral-conversations" || info.http_status !== 400 || sent_images === 1) return null;

  // pi-ai 在 JSON 错误体前附加状态码，网关也可能返回纯文本或被截断的正文。
  const start = error.indexOf("{");
  if (start < 0) return null;
  let body;
  try {
    body = read_json_record(JSON.parse(error.slice(start)));
  } catch {
    return null; // 无法确认错误码时透传原错误。
  }
  if (read_json_string(body.code) !== MISTRAL_IMAGE_LIMIT) return null;
  const maximum = Number(/maximum allowed of (\d+)/i.exec(read_json_string(body.message))?.[1]);
  return {
    ...limit,
    max_images:
      maximum >= 1 && maximum < sent_images ? maximum : Math.floor(sent_images * RETRY_RATIO),
  };
}
